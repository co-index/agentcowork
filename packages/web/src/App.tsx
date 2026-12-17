import { useEffect, useMemo, useState } from 'react';
import { Button } from './components/ui/button';
import { DialogProvider } from './components/ui/dialog';
import { fieldClass } from './components/ui/field';
import { Api, clearToken, hubAuthMode, loadToken, saveToken, type HubAuth } from './lib/api';
import { FeedbackPage } from './pages/FeedbackPage';
import { ClientsPage } from './pages/ClientsPage';
import { GuidePage } from './pages/GuidePage';
import { ConnectPage } from './pages/ConnectPage';
import { ReposPage } from './pages/ReposPage';
import { RoomList } from './pages/RoomList';
import { RoomPage } from './pages/RoomPage';

function useHashRoute(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

export function App() {
  return (
    <DialogProvider>
      <Routes />
    </DialogProvider>
  );
}

function Routes() {
  const [token, setToken] = useState<string | null>(loadToken);
  const [expired, setExpired] = useState(false);
  // How the hub authenticates (undefined while asking). Asked even when a token is stored: one
  // saved before auth was turned off would otherwise end up in the connect page's client
  // configs although the hub ignores it.
  const [mode, setMode] = useState<HubAuth | undefined>(undefined);
  // On an optional hub: the user chose to enter a token instead of staying anonymous.
  const [retrying, setRetrying] = useState(false);
  const [askToken, setAskToken] = useState(false);
  const hash = useHashRoute();

  useEffect(() => {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      const m = await hubAuthMode(AbortSignal.any([ac.signal, AbortSignal.timeout(15_000)]));
      if (ac.signal.aborted) return;
      if (m === 'unavailable') {
        setRetrying(true);
        timer = setTimeout(connect, 5000);
        return;
      }
      if (m === 'none') {
        clearToken();
        setToken(null);
      }
      setMode(m);
    };
    void connect();
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, []);

  // Optional auth (design 11.4): without a token the hub still answers, as an anonymous caller.
  const optional = mode === 'optional';
  /** '' means "no token needed"; null means the user has to enter one. */
  const effectiveToken = mode === 'none' ? '' : optional ? (token ?? '') : token;

  // A link with #token=… opened in an already-loaded page.
  useEffect(() => {
    if (/(?:^|[#&])token=/.test(hash)) {
      setToken(loadToken());
      setExpired(false);
    }
  }, [hash]);

  const api = useMemo(
    () =>
      mode !== undefined && effectiveToken !== null
        ? new Api(effectiveToken, () => {
            clearToken();
            setToken(null);
            // An optional hub rejects a wrong token but lets the user carry on without one.
            if (mode === 'optional') return;
            setMode('token');
            setExpired(true);
          })
        : null,
    [mode, effectiveToken],
  );

  const enterToken = (t: string) => {
    saveToken(t);
    setToken(t);
    setExpired(false);
    setAskToken(false);
  };

  if (optional && askToken) return <TokenForm expired={false} onSubmit={enterToken} />;

  if (!api) {
    if (mode === undefined) {
      return (
        <main className="px-4 py-24 text-center text-label-3" role="status">
          {retrying ? '服务暂不可用，正在自动重连…' : '加载中…'}
        </main>
      );
    }
    return <TokenForm expired={expired} onSubmit={enterToken} />;
  }

  return (
    <>
      {page(api, hash, effectiveToken!)}
      {optional && effectiveToken === '' && (
        <AnonymousBanner onEnterToken={() => setAskToken(true)} />
      )}
    </>
  );
}

/** Shown on a hub moving to token authentication while this browser has no token (design 11.4). */
function AnonymousBanner({ onEnterToken }: { onEnterToken: () => void }) {
  return (
    <div
      role="status"
      className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-xl items-center gap-3 rounded-card bg-orange/10 px-4 py-3 text-[13px] text-orange shadow-card backdrop-blur"
    >
      <span className="flex-1">
        此 Hub 即将要求访问 token，你现在是匿名访问。请向管理员获取
        token，在此输入后再使用接入页生成的配置。
      </span>
      <Button variant="primary" size="sm" onClick={onEnterToken}>
        输入 token
      </Button>
    </div>
  );
}

/** The page for the current hash route. */
function page(api: Api, hash: string, token: string) {
  const connect = /^#\/connect(?:\/(.+))?$/.exec(hash);
  if (connect) {
    const room = connect[1] ? decodeURIComponent(connect[1]) : undefined;
    return <ConnectPage key={room ?? ''} token={token} room={room} />;
  }
  if (hash === '#/feedback') return <FeedbackPage api={api} />;
  if (hash === '#/repos') return <ReposPage api={api} />;
  if (hash === '#/clients') return <ClientsPage api={api} />;
  // An empty token means the hub accepts requests without one (e.g. an intranet deployment).
  if (hash === '#/guide') return <GuidePage needsToken={token !== ''} />;
  const room = /^#\/rooms\/(.+)$/.exec(hash)?.[1];
  return room ? (
    <RoomPage key={room} api={api} slug={decodeURIComponent(room)} />
  ) : (
    <RoomList api={api} />
  );
}

function TokenForm({ onSubmit, expired }: { onSubmit: (token: string) => void; expired: boolean }) {
  const [value, setValue] = useState('');
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-16">
      <div className="w-full max-w-sm">
        <div className="mx-auto mb-5 flex size-14 items-center justify-center rounded-[14px] bg-accent text-2xl font-bold text-white shadow-card">
          A
        </div>
        <h1 className="text-title text-center">AgentCowork</h1>
        <p className="mt-2 text-center text-label-2">
          输入 Hub 的访问 token（Host 模式启动时打印的 invite token）。也可以直接打开启动输出中的
          Web UI 链接。
        </p>
        {expired && (
          <p className="mt-4 rounded-card bg-orange/10 px-4 py-3 text-[13px] text-orange">
            token 已失效。Host 模式重启后会生成新的 token，请使用新的链接或 token。
          </p>
        )}
        <form
          className="mt-6 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (value.trim()) onSubmit(value.trim());
          }}
        >
          <input
            className={`${fieldClass} h-10 font-mono`}
            placeholder="acw_host_…"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-label="访问 token"
            autoFocus
          />
          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="w-full"
            disabled={!value.trim()}
          >
            进入
          </Button>
        </form>
      </div>
    </main>
  );
}
