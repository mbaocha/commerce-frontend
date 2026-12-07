import { embed } from '@/utils/embeddings';

export async function embedFaqAnswer(question: string, answer: string) {
  const content = answer.trim();
  const embedding = await embed(`Q: ${question.trim()}\nA: ${content}`);
  return { content, embedding };
}
