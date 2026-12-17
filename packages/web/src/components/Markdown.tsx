import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const PROSE = [
  'prose prose-sm max-w-none leading-relaxed break-words',
  '[--tw-prose-body:var(--c-label)] [--tw-prose-headings:var(--c-label)] [--tw-prose-links:var(--c-accent)]',
  '[--tw-prose-code:var(--c-label)] [--tw-prose-bold:var(--c-label)] [--tw-prose-bullets:var(--c-label-3)]',
  '[--tw-prose-counters:var(--c-label-3)] [--tw-prose-hr:var(--c-separator)] [--tw-prose-quotes:var(--c-label-2)]',
  '[--tw-prose-quote-borders:var(--c-separator-strong)] [--tw-prose-th-borders:var(--c-separator-strong)]',
  '[--tw-prose-td-borders:var(--c-separator)] [--tw-prose-pre-bg:var(--c-fill)] [--tw-prose-pre-code:var(--c-label)]',
  'prose-headings:mt-4 prose-headings:mb-1.5 prose-headings:font-semibold [&>:first-child]:mt-0',
  'prose-h1:text-base prose-h2:text-[0.9375rem] prose-h3:text-sm prose-h4:text-sm',
  'prose-a:no-underline hover:prose-a:underline',
  'prose-code:rounded prose-code:bg-fill prose-code:px-1 prose-code:font-mono prose-code:font-normal prose-code:before:content-none prose-code:after:content-none',
  'prose-pre:rounded-[8px] prose-pre:bg-fill [&_pre_code]:bg-transparent [&_pre_code]:px-0',
].join(' ');

/**
 * Renders agent-written markdown. react-markdown never renders raw HTML, so room content
 * cannot inject markup or scripts into the page.
 */
export function Markdown({ text }: { text: string }) {
  return (
    // Headings stay close to body size: agent messages and board sections are short documents
    // inside cards, and full-size headings would outweigh the sender line and the card itself.
    <div className={PROSE}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          table: ({ children }) => (
            <div className="my-3 max-w-full overflow-x-auto">
              <table className="my-0">{children}</table>
            </div>
          ),
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
