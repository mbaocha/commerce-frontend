const VOYAGE_MODEL = 'voyage-3-lite';
const MAX_BATCH_SIZE = 128; // Voyage recommended max items per request

async function voyageEmbed(inputs: string[]): Promise<number[][]> {
  const localMeter = process.env.BOOKING_VOYAGE_METER_URL;
  let endpoint = 'https://api.voyageai.com/v1/embeddings';
  let apiKey = process.env.VOYAGE_API_KEY;
  if (localMeter !== undefined) {
    const url = new URL(localMeter);
    if (process.env.DIALOGCART_LOCAL_DEVELOPMENT !== '1'
      || url.origin !== `http://127.0.0.1:${url.port}`
      || !url.port || url.href !== `${url.origin}/v1/embeddings`) {
      throw new Error('Invalid local Voyage meter endpoint');
    }
    endpoint = url.href;
    apiKey = process.env.BOOKING_VOYAGE_CAPABILITY;
  }
  if (!apiKey) {
    throw new Error(localMeter === undefined ? 'VOYAGE_API_KEY is not set' : 'Local Voyage capability is not set');
  }

  const response = await fetch(endpoint, {
    ...(localMeter === undefined ? {} : { redirect: 'error' }),
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ input: inputs, model: VOYAGE_MODEL }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Voyage API error ${response.status}: ${body}`);
  }

  const data = await response.json();
  // Sort by index to guarantee order matches input array
  return (data.data as { index: number; embedding: number[] }[])
    .sort((a, b) => a.index - b.index)
    .map(d => d.embedding);
}

// Single text — used for queries and Q&A / service / room indexing
export async function embed(text: string): Promise<number[]> {
  const results = await voyageEmbed([text]);
  return results[0]!;
}

// Batch — used for document chunks: one API call regardless of chunk count
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const results: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH_SIZE) {
    const batch = texts.slice(i, i + MAX_BATCH_SIZE);
    const embeddings = await voyageEmbed(batch);
    results.push(...embeddings);
  }
  return results;
}
