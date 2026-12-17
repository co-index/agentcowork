import type { MessageView } from '@agentcowork/shared';
import { useEffect, useRef, useState } from 'react';
import type { Api, RoomDetail } from './api';
import { addMessage, createCatchUp, lastSeq } from './catchup';
import { mergeMessages } from './format';
import { linkNotice } from './link-state';
import { watchRoomDetail } from './room-refresh';

/** Owns a single stream and both reconciliation reads for a mounted room. */
export function useRoomSync(api: Api, slug: string, pageSize: number) {
  const [detail, setDetail] = useState<RoomDetail | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [live, setLive] = useState(false);
  // The hub announced a restart; shown until the stream is back.
  const [updating, setUpdating] = useState(false);
  // Do not enable sending until the stream, room detail and message gap have recovered.
  const [lost, setLost] = useState(false);
  const [catchingUp, setCatchingUp] = useState(false);
  const [refreshingAfterLoss, setRefreshingAfterLoss] = useState(false);
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);
  const refreshDetail = () => refreshRef.current?.();

  useEffect(() => {
    const ac = new AbortController();
    let revision = 0;
    let awaitingSnapshot = false;
    const refresh = watchRoomDetail(
      async (signal) => {
        const started = revision;
        const room = await api.room(slug, signal);
        if (!signal.aborted && started === revision && awaitingSnapshot) {
          awaitingSnapshot = false;
          setRefreshingAfterLoss(false);
        }
        return room;
      },
      (snapshot) => {
        setDetail(snapshot);
        setRefreshError(null);
      },
      setRefreshError,
      ac.signal,
    );
    refreshRef.current = refresh;
    const initial = api
      .messages(slug, { limit: pageSize }, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        catchUp.loaded(lastSeq(res.messages));
        setMessages((cur) => mergeMessages(cur, res.messages));
        setHasOlder(res.has_more);
      })
      .catch(() => undefined);

    // The stream only carries events after it opened: fetch what was posted between the initial
    // load and the first connection, or while a dropped connection was retrying. The cursor and
    // the retries live in createCatchUp, so a failed catch-up is retried and never skipped.
    const catchUp = createCatchUp({
      fetchPage: (afterSeq, signal) =>
        api.messages(slug, { after_seq: afterSeq, limit: pageSize }, signal),
      ready: initial,
      onMessages: (missed) => setMessages((cur) => mergeMessages(cur, missed)),
      onFailed: setCatchingUp,
      signal: ac.signal,
    });
    let reconnecting = false;
    void api.subscribe(
      slug,
      {
        onOpen: () => {
          if (reconnecting) {
            revision++;
            awaitingSnapshot = true;
            setRefreshingAfterLoss(true);
            setCatchingUp(true);
            reconnecting = false;
          }
          setLive(true);
          setLost(false);
          setUpdating(false);
          void catchUp.run();
          void refresh();
        },
        onClose: () => {
          reconnecting = true;
          setLive(false);
          setLost(true);
          catchUp.disconnected();
        },
        onRestarting: () => {
          reconnecting = true;
          setLive(false);
          setLost(true);
          setUpdating(true);
          catchUp.disconnected();
        },
        onMessage: (m) => {
          catchUp.live(m.seq);
          setMessages((cur) => addMessage(cur, m));
          // System messages announce joins, stage changes, board edits and pauses;
          // questions and replies change the pending-question list.
          if (m.sender_type === 'system' || m.kind === 'question' || m.reply_to_seq !== null)
            void refresh();
        },
        onMembers: refresh,
      },
      ac.signal,
    );
    return () => {
      refreshRef.current = null;
      ac.abort();
      setLive(false);
      setLost(false);
      setUpdating(false);
      setCatchingUp(false);
      setRefreshingAfterLoss(false);
      setRefreshError(null);
    };
  }, [api, slug]);

  const notice = linkNotice({
    restarting: updating,
    lost,
    catchUpFailed: catchingUp || refreshingAfterLoss,
    error: refreshError,
  });
  return {
    detail,
    messages,
    setMessages,
    hasOlder,
    setHasOlder,
    refreshDetail,
    notice,
    live,
    updating,
    lost,
  };
}
