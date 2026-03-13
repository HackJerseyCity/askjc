const Database = require("better-sqlite3");
const path = require("path");

const dbPath = process.env.DB_PATH || path.join(__dirname, "data", "askjc.db");
const db = new Database(dbPath);

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS answers (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    tool_steps TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS queries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT NOT NULL,
    stemmed TEXT NOT NULL,
    cached INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

function saveAnswer(id, question, answer, toolSteps) {
  const stmt = db.prepare(
    "INSERT INTO answers (id, question, answer, tool_steps) VALUES (?, ?, ?, ?)"
  );
  stmt.run(id, question, answer, JSON.stringify(toolSteps));
}

function getAnswer(id) {
  const row = db.prepare("SELECT * FROM answers WHERE id = ?").get(id);
  if (!row) return null;
  return {
    id: row.id,
    question: row.question,
    answer: row.answer,
    toolSteps: JSON.parse(row.tool_steps),
    createdAt: row.created_at,
  };
}

// --- Semantic cache ---

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "do", "does", "did", "have", "has", "had", "i", "me", "my", "we", "our",
  "you", "your", "it", "its", "he", "she", "they", "them", "their",
  "what", "which", "who", "whom", "this", "that", "these", "those",
  "am", "will", "would", "shall", "should", "can", "could", "may", "might",
  "to", "of", "in", "for", "on", "with", "at", "by", "from", "as",
  "into", "about", "between", "through", "during", "before", "after",
  "and", "but", "or", "nor", "not", "no", "so", "if", "then",
  "how", "where", "when", "why", "all", "any", "some", "there",
  "just", "also", "than", "very", "too", "get", "got",
]);

function simpleStem(word) {
  // Very basic suffix stripping — just enough to match common variants
  return word
    .replace(/ies$/, "i")
    .replace(/ment$/, "")
    .replace(/(ing|tion|sion|ness|ence|ance)$/, "")
    .replace(/([^s])s$/, "$1")
    .replace(/ed$/, "")
    .replace(/er$/, "")
    .replace(/ly$/, "")
    .replace(/e$/, "");  // normalize trailing e: replace -> replac
}

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/['']/g, "")     // don't -> dont
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w))
    .map(simpleStem);
}

function jaccard(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

const SIMILARITY_THRESHOLD = 0.5;

function findSimilarAnswer(question) {
  const tokens = tokenize(question);
  if (tokens.length === 0) return null;

  const rows = db.prepare(
    "SELECT * FROM answers ORDER BY created_at DESC LIMIT 500"
  ).all();

  let best = null;
  let bestScore = 0;

  for (const row of rows) {
    const score = jaccard(tokens, tokenize(row.question));
    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }

  if (best && bestScore >= SIMILARITY_THRESHOLD) {
    return {
      id: best.id,
      question: best.question,
      answer: best.answer,
      toolSteps: JSON.parse(best.tool_steps),
      createdAt: best.created_at,
      similarity: bestScore,
    };
  }
  return null;
}

// --- Query logging ---

function logQuery(question, cached) {
  const stemmed = tokenize(question).sort().join(" ");
  db.prepare(
    "INSERT INTO queries (question, stemmed, cached) VALUES (?, ?, ?)"
  ).run(question, stemmed, cached ? 1 : 0);
}

function getTopQueries(limit = 25) {
  return db.prepare(`
    SELECT stemmed, COUNT(*) as count,
           MIN(question) as example,
           SUM(cached) as cache_hits,
           MAX(created_at) as last_asked
    FROM queries
    GROUP BY stemmed
    ORDER BY count DESC
    LIMIT ?
  `).all(limit);
}

function getQueryStats() {
  const total = db.prepare("SELECT COUNT(*) as n FROM queries").get().n;
  const cached = db.prepare("SELECT COUNT(*) as n FROM queries WHERE cached = 1").get().n;
  const unique = db.prepare("SELECT COUNT(DISTINCT stemmed) as n FROM queries").get().n;
  return { total, cached, unique };
}

module.exports = { saveAnswer, getAnswer, findSimilarAnswer, logQuery, getTopQueries, getQueryStats };
