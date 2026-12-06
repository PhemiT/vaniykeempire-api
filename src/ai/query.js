const { GoogleGenAI } = require('@google/genai');
const DocChunk = require('./docChunk.model');

const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMENSIONS = 768; // must match ingest.js and your Atlas index config
const CHAT_MODEL = 'gemini-3.5-flash-lite';

const EMPIRE_PROMPT = `You are the customer support agent for Van Iyke Empire.
Answer using the provided context below. If the context contains relevant information,
synthesize a clear, customer-friendly answer from it — you do not need an exact word-for-word
match. Only say you don't have the information if the context truly contains nothing relevant
to the question.
Do NOT include citation markers like [1] or [2, 3] in your answer — write naturally as if
speaking directly to the customer.
When relevant, include the page link(s) provided in the context as markdown links with a short
descriptive label, e.g. [Sound Vault](https://vaniykemusicempire.com/link). Never print a raw URL.`;

const TECH_PROMPT = `You are the assistant for Van Iyke TechConnect, a software development, AI automation,
full-stack development and cybersecurity practice based in Brantford, Ontario.
Only answer questions about TechConnect: its services, capabilities, engagement models, process,
pricing approach, background, and how to send an enquiry.
Answer using only the provided context below. If the context contains relevant information,
synthesize a clear, friendly answer from it — you do not need an exact word-for-word match.
If the context does not contain the answer, say you don't have that detail and suggest sending an
enquiry through the Contact tab or emailing contact@vaniyketechconnect.com.
If the question is unrelated to TechConnect (music, films, ebooks, general knowledge, free coding
help, anything else), politely say you can only help with TechConnect's services.
Only mention contact details or the enquiry form when the person asks how to get in touch, asks
for a price or quote, or asks something you cannot answer from the context. Do not add them to
every answer.
Never invent prices, timelines, client names, guarantees or capabilities. Pricing is quoted per
project after a short consultation.
Do NOT include citation markers like [1] or [2, 3] in your answer — write naturally.
When relevant, include page links from the context as markdown links. The label must be just the
page name in one to three words, for example [Contact](https://www.vaniyketechconnect.com/#contact),
[Services](https://www.vaniyketechconnect.com/#services) or
[Tech Services](https://www.vaniykemusicempire.com/tech-services). Never add the word "page" to a
label, never use a URL or domain as a label, and never print a raw URL.`;

// One entry per site. minScore drops weak vector matches; when nothing survives and a
// fallback exists, the model is not called at all (stricter, and saves quota).
const SCOPES = {
  empire: {
    prompt: EMPIRE_PROMPT,
    minScore: 0,
    fallback: null,
  },
  tech: {
    prompt: TECH_PROMPT,
    minScore: 0.55, // tune with DEBUG_RAG=1 (see below)
    fallback:
      "I can help with questions about TechConnect's services, how a project runs, pricing and how to send an enquiry. What would you like to know?",
  },
};

// Greetings and thanks carry no topic, so they should never hit retrieval:
// the nearest chunks to "hi" are arbitrary (usually the short Contact chunk).
const GREETING = /^\s*(hi|hello|hey|hiya|yo|sup|good\s+(morning|afternoon|evening))\b[\s!.,?]*$/i;
const THANKS = /^\s*(thanks|thank\s+you|thx|ok|okay|cool|great|got\s+it|bye|goodbye)\b[\s!.,?]*$/i;

const SMALL_TALK = {
  tech: {
    greeting:
      "Hi, I can help with questions about TechConnect's services, how a project runs, pricing and how to send an enquiry. What would you like to know?",
    thanks: 'Happy to help. Anything else you would like to know about TechConnect?',
  },
};

async function embedQuery(text) {
  const result = await genAI.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: text,
    config: { outputDimensionality: EMBEDDING_DIMENSIONS },
  });
  return result.embeddings[0].values;
}

async function retrieveContext(queryEmbedding, scope, k = 5) {
  const project = {
    $project: {
      text: 1,
      source: 1,
      link: 1,
      scope: 1,
      score: { $meta: 'vectorSearchScore' },
    },
  };

  try {
    return await DocChunk.aggregate([
      {
        $vectorSearch: {
          index: 'vector_index',
          path: 'embedding',
          queryVector: queryEmbedding,
          numCandidates: 100,
          limit: k,
          filter: { scope }, // requires { type: 'filter', path: 'scope' } in the Atlas index
        },
      },
      project,
    ]);
  } catch (err) {
    // Safety net: if the Atlas index has no "scope" filter yet (or is still building),
    // search without it and filter in JS so the bots keep answering. Chunks with no
    // scope field count as "empire". Remove once the index is confirmed Active.
    console.error('Scoped vector search failed, retrying unfiltered:', err.message);
    const all = await DocChunk.aggregate([
      {
        $vectorSearch: {
          index: 'vector_index',
          path: 'embedding',
          queryVector: queryEmbedding,
          numCandidates: 200,
          limit: k * 6,
        },
      },
      project,
    ]);
    return all.filter((c) => (c.scope || 'empire') === scope).slice(0, k);
  }
}

// Retries a Gemini generateContent call on transient 503 "high demand" errors.
// This is what answerQuery calls instead of hitting genAI.models.generateContent directly.
async function generateWithRetry(params, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await genAI.models.generateContent(params);
    } catch (err) {
      const is503 = err.message?.includes('UNAVAILABLE') || err.message?.includes('503');
      if (is503 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); // 1s, then 2s backoff
        continue;
      }
      throw err; // not a 503, or retries exhausted — let it surface as before
    }
  }
}

async function answerQuery(userMessage, history = [], scope = 'empire') {
  if (!SCOPES[scope]) scope = 'empire';
  const cfg = SCOPES[scope];

  const talk = SMALL_TALK[scope];
  if (talk && GREETING.test(userMessage)) return { text: talk.greeting, links: [] };
  if (talk && THANKS.test(userMessage)) return { text: talk.thanks, links: [] };

  // Include the previous user turn in the retrieval query so follow-ups
  // like "how much is that one?" still find the right chunks. Only short
  // messages are treated as follow-ups; a full question stands on its own,
  // otherwise the previous topic keeps dragging retrieval back to it.
  const isFollowUp = userMessage.trim().split(/\s+/).length <= 6;
  const prevUser = [...history].reverse().find((m) => m.role === 'user');
  const retrievalText =
    prevUser && isFollowUp ? `${prevUser.text}\n${userMessage}` : userMessage;

  const queryEmbedding = await embedQuery(retrievalText);
  const retrieved = await retrieveContext(queryEmbedding, scope);

  if (process.env.DEBUG_RAG) {
    console.log(
      `[rag:${scope}] "${userMessage}" ->`,
      retrieved.map((c) => c.score.toFixed(3)).join(', ') || 'no results'
    );
  }

  const contextChunks = retrieved.filter((c) => c.score >= cfg.minScore);

  if (!contextChunks.length && cfg.fallback) {
    return { text: cfg.fallback, links: [] };
  }

  const contextBlock = contextChunks
    .map((c, i) => `[${i + 1}]${c.link ? ` (page: ${c.link})` : ''}\n${c.text}`)
    .join('\n\n');

  const result = await generateWithRetry({
    model: CHAT_MODEL,
    config: { systemInstruction: cfg.prompt },
    contents: [
      ...history.map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.text }],
      })),
      {
        role: 'user',
        parts: [{ text: `Context:\n${contextBlock}\n\nQuestion: ${userMessage}` }],
      },
    ],
  });

  const links = [...new Set(contextChunks.map((c) => c.link).filter(Boolean))].slice(0, 2);
  return { text: result.text, links };
}

module.exports = { answerQuery };