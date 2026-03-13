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

module.exports = { saveAnswer, getAnswer };
