import { eq } from 'drizzle-orm';

import { connection, db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { generateQueryEmbedding } from '@/utils/faq-embeddings';

export type FAQSearchInput = {
  organizationId: number;
  query: string;
  limit: number;
  threshold: number;
  vectorCandidates: number;
  tone?: string;
  category?: string;
};

export type FAQSearchResult = {
  id: number;
  question: string;
  answer: string;
  answerVariant?: string; // WhatsApp-friendly variant if available
  category: string | null;
  tone: string | null;
  similarityScore: number;
};

export async function searchFAQs(input: FAQSearchInput): Promise<{
  faqs: FAQSearchResult[];
  totalMatches: number;
}> {
  // Verify organization exists
  const [organization] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, input.organizationId))
    .limit(1);

  if (!organization) {
    return {
      faqs: [],
      totalMatches: 0,
    };
  }

  // Generate embedding for query
  // Use dedicated query embedding function that embeds just the query text
  // (not formatted as question+answer like stored FAQs)
  const queryEmbedding = await generateQueryEmbedding(input.query);
  console.log('[searchFAQs] Embedding generated:', queryEmbedding ? `SUCCESS (${queryEmbedding.length} dims)` : 'FAILED');
  
  if (!queryEmbedding) {
    console.error('[searchFAQs] Embedding generation failed for query:', input.query);
    // If embedding generation fails, return empty results
    return {
      faqs: [],
      totalMatches: 0,
    };
  }

  // Convert embedding to pgvector format: '[0.1,0.2,0.3,...]'
  // Using string interpolation for vector is safe since we control the format (numbers only)
  const embeddingString = `[${queryEmbedding.join(',')}]`;

  // Build WHERE conditions with proper parameterization
  const conditions: string[] = [
    'organization_id = $1',
    'embedding IS NOT NULL',
    'is_visible = true',
  ];
  const params: (string | number)[] = [input.organizationId];
  let paramIndex = 2;

  if (input.tone) {
    conditions.push(`tone = $${paramIndex}`);
    params.push(input.tone);
    paramIndex++;
  }

  if (input.category) {
    conditions.push(`category = $${paramIndex}`);
    params.push(input.category);
    paramIndex++;
  }

  // Add limit parameter
  const limitParamIndex = paramIndex;
  params.push(input.vectorCandidates);

  // Execute vector search with cosine similarity using raw SQL
  // pgvector operations require raw SQL since Drizzle doesn't support vector operators
  // Using string interpolation for vector casting (safe - we control the format)
  // Note: <=> is cosine distance (0 = identical, 2 = opposite)
  // For normalized vectors, cosine similarity = 1 - cosine_distance
  const query = `
    SELECT 
      id,
      question,
      answer,
      answer_variants,
      category,
      tone,
      embedding <=> '${embeddingString}'::vector(768) as cosine_distance,
      1 - (embedding <=> '${embeddingString}'::vector(768)) as similarity_score
    FROM faq_answers
    WHERE ${conditions.join(' AND ')}
    ORDER BY embedding <=> '${embeddingString}'::vector(768)
    LIMIT $${limitParamIndex}
  `;

  console.log('[searchFAQs] Executing vector search query');
  console.log('[searchFAQs] Query params:', { organizationId: input.organizationId, limit: input.vectorCandidates });
  console.log('[searchFAQs] Query text:', input.query);
  
  const result = await connection.query(query, params);
  const candidates = result.rows;
  
  console.log('[searchFAQs] Candidates found:', candidates.length);
  if (candidates.length > 0) {
    const topCandidate = candidates[0];
    console.log('[searchFAQs] Top candidate:', {
      id: topCandidate.id,
      question: topCandidate.question,
      cosine_distance: topCandidate.cosine_distance,
      similarity_score: topCandidate.similarity_score,
    });
  }

  // Filter by threshold and limit
  const results = candidates
    .filter((row: any) => {
      const score = parseFloat(row.similarity_score);
      const passes = score >= input.threshold;
      if (!passes && candidates.length > 0) {
        console.log(`[searchFAQs] Filtered out FAQ ${row.id} (score: ${score.toFixed(4)} < threshold: ${input.threshold})`);
      }
      return passes;
    })
    .slice(0, input.limit)
    .map((row: any) => {
      // Extract WhatsApp variant if available
      // answer_variants is JSONB array, structure: [{ answer: "...", tone: "...", emoji_level: "..." }, ...]
      let answerVariant: string | undefined;
      if (row.answer_variants && Array.isArray(row.answer_variants) && row.answer_variants.length > 0) {
        const firstVariant = row.answer_variants[0];
        // Use first variant's answer if it exists, otherwise fall back to canonical answer
        answerVariant = (typeof firstVariant === 'object' && firstVariant !== null && 'answer' in firstVariant)
          ? String(firstVariant.answer)
          : row.answer;
      }

      return {
        id: row.id,
        question: row.question,
        answer: row.answer,
        answerVariant,
        category: row.category,
        tone: row.tone,
        similarityScore: parseFloat(row.similarity_score),
      } as FAQSearchResult;
    });

  console.log('[searchFAQs] Final results after threshold filter:', results.length);
  
  return {
    faqs: results,
    totalMatches: results.length,
  };
}

