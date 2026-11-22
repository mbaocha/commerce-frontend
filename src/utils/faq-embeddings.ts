import { pipeline } from '@xenova/transformers';

/**
 * Formats FAQ question and answer for vector embedding.
 * Returns a clean text block with question on first line, answer on second line.
 * No modifications, tone, emoji, or variants are included.
 *
 * @param question - The canonical FAQ question
 * @param answer - The canonical FAQ answer
 * @returns Plain text string suitable for generating embeddings
 */
export function formatFAQForEmbedding(question: string, answer: string): string {
  // Trim whitespace but preserve the original text
  const cleanQuestion = question.trim();
  const cleanAnswer = answer.trim();

  // Return question on first line, answer on second line
  return `${cleanQuestion}\n${cleanAnswer}`;
}

// Singleton pattern: Cache the model instance across requests
let embeddingPipeline: any = null;

/**
 * Gets or initializes the embedding pipeline.
 * The model is cached after first load to avoid reloading on every request.
 */
async function getEmbeddingPipeline() {
  if (!embeddingPipeline) {
    // Load the model on first use (downloads if not cached)
    embeddingPipeline = await pipeline(
      'feature-extraction',
      'Xenova/gte-base', // 768-dimensional embeddings (better semantic similarity)
      {
        // Optional: Configure cache directory (defaults to .cache/transformers)
        cache_dir: '.cache/transformers',
        // Use quantized model for faster inference (slightly less accurate)
        quantized: false,
      }
    );
  }
  return embeddingPipeline;
}

/**
 * Generates a 768-dimensional embedding for FAQ question and answer using @xenova/transformers.
 * Uses mean pooling and normalization for optimal cosine similarity search.
 *
 * @param question - The canonical FAQ question
 * @param answer - The canonical FAQ answer
 * @returns 768-dimensional embedding vector or null if generation fails
 */
export async function generateEmbedding(
  question: string,
  answer: string
): Promise<number[] | null> {
  try {
    const embeddingText = formatFAQForEmbedding(question, answer);
    const extractor = await getEmbeddingPipeline();

    // Generate embedding
    const output = await extractor(embeddingText, {
      pooling: 'mean', // Use mean pooling for sentence embeddings
      normalize: true, // Normalize embeddings (good for cosine similarity)
    });

    // Convert tensor to array
    const embedding = Array.from(output.data) as number[];

    // Verify dimension (should be 768)
    if (embedding.length !== 768) {
      console.error(`Expected 768 dimensions, got ${embedding.length}`);
      return null;
    }

    return embedding;
  } catch (error) {
    console.error('Error generating embedding:', error);
    return null;
  }
}

/**
 * Generates a 768-dimensional embedding for FAQ question only.
 * Used when storing FAQs - we embed just the question since users search by question.
 * This ensures stored embeddings match the format of query embeddings for better similarity scores.
 *
 * @param question - The FAQ question text
 * @returns 768-dimensional embedding vector or null if generation fails
 */
export async function generateQuestionEmbedding(
  question: string
): Promise<number[] | null> {
  try {
    const cleanQuestion = question.trim();
    if (!cleanQuestion) {
      return null;
    }

    const extractor = await getEmbeddingPipeline();

    // Generate embedding for question text only
    const output = await extractor(cleanQuestion, {
      pooling: 'mean', // Use mean pooling for sentence embeddings
      normalize: true, // Normalize embeddings (good for cosine similarity)
    });

    // Convert tensor to array
    const embedding = Array.from(output.data) as number[];

    // Verify dimension (should be 768)
    if (embedding.length !== 768) {
      console.error(`Expected 768 dimensions, got ${embedding.length}`);
      return null;
    }

    return embedding;
  } catch (error) {
    console.error('Error generating question embedding:', error);
    return null;
  }
}

/**
 * Generates a 768-dimensional embedding for a search query.
 * For search queries, we embed just the query text directly (not formatted as question+answer).
 * This provides better semantic matching with stored FAQ embeddings.
 *
 * @param query - The search query text
 * @returns 768-dimensional embedding vector or null if generation fails
 */
export async function generateQueryEmbedding(
  query: string
): Promise<number[] | null> {
  try {
    const cleanQuery = query.trim();
    if (!cleanQuery) {
      return null;
    }

    const extractor = await getEmbeddingPipeline();

    // Generate embedding for query text directly
    const output = await extractor(cleanQuery, {
      pooling: 'mean', // Use mean pooling for sentence embeddings
      normalize: true, // Normalize embeddings (good for cosine similarity)
    });

    // Convert tensor to array
    const embedding = Array.from(output.data) as number[];

    // Verify dimension (should be 768)
    if (embedding.length !== 768) {
      console.error(`Expected 768 dimensions, got ${embedding.length}`);
      return null;
    }

    return embedding;
  } catch (error) {
    console.error('Error generating query embedding:', error);
    return null;
  }
}

