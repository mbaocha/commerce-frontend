import type { Question } from '@/services/chatReply';

export function ReplyContext({ question }: { question: Question }) {
  return (
    <blockquote className="my-2 max-w-full border-l-2 border-slate-400 pl-3 text-left text-sm [overflow-wrap:anywhere]">
      <strong>
        { `Reply to message ${question.source} · Question ${question.position}` }
      </strong>
      <br />
      <bdi>{question.preview}</bdi>
      {question.truncated && '…'}
    </blockquote>
  );
}
