require("dotenv").config();
const express = require("express");
const Anthropic = require("@anthropic-ai/sdk").default;
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { saveAnswer, getAnswer, findSimilarAnswer, logQuery, getTopQueries, getQueryStats } = require("./db");

const app = express();
app.use(express.json());

// --- Request logging ---
app.use((req, res, next) => {
  if (req.path === "/up") return next();
  const start = Date.now();
  res.on("finish", () => {
    console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - start}ms`);
  });
  next();
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/up", (req, res) => res.send("OK"));

const anthropic = new Anthropic();

// --- Tool definitions for Claude ---

const tools = [
  {
    name: "search_jc_website",
    description:
      "Search the official Jersey City government website (jerseycitynj.gov) for information about city services, departments, permits, events, contacts, and general government information. Use this for questions about city operations, services, people, departments, and how-to questions.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query to find relevant information on the JC website",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_jc_page",
    description:
      "Fetch and read the text content of a specific page on jerseycitynj.gov. Use this after searching to read the full content of a relevant result page and get detailed information like contacts, phone numbers, hours, requirements, etc.",
    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The full URL of the jerseycitynj.gov page to fetch",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "search_municipal_code",
    description:
      "Search the Jersey City municipal code (legal ordinances and regulations) on Municode. Use this for questions about laws, regulations, zoning, permits, ordinances, legal requirements, code violations, and what is or isn't allowed by city law.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query to find relevant municipal code sections",
        },
      },
      required: ["query"],
    },
  },
];

// --- JC Website session management ---
// The JC search API requires a valid ASP.NET session cookie.
// We obtain one by hitting the homepage, then reuse it for searches.

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.3 Safari/605.1.15";
const JC_PROVIDERS = '["6189744-20174812","6189660-20479241","6189660-20894076"]';

let jcSessionCookie = null;
let jcSessionExpiry = 0;

const FETCH_TIMEOUT = 10000; // 10s timeout for external requests

async function getJCSession() {
  if (jcSessionCookie && Date.now() < jcSessionExpiry) {
    return jcSessionCookie;
  }
  const resp = await fetch("https://www.jerseycitynj.gov/", {
    headers: { "User-Agent": UA },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  const setCookie = resp.headers.getSetCookie?.() || [];
  const sessionCookie = setCookie
    .map((c) => c.split(";")[0])
    .filter((c) => c.startsWith("ASP.NET_SessionId="))
    .join("; ");
  if (sessionCookie) {
    jcSessionCookie = sessionCookie;
    jcSessionExpiry = Date.now() + 15 * 60 * 1000; // 15 min
  }
  return jcSessionCookie;
}

// --- Tool execution ---

async function searchJCWebsite(query) {
  try {
    const cookie = await getJCSession();
    const url = `https://www.jerseycitynj.gov/WebApi/search/search?q=${encodeURIComponent(query)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        Accept: "application/json, text/javascript, */*; q=0.01",
        "User-Agent": UA,
        Origin: "https://www.jerseycitynj.gov",
        Referer: "https://www.jerseycitynj.gov/search/default.aspx",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JC_PROVIDERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    const data = await resp.json();
    if (Array.isArray(data)) {
      return data.slice(0, 10).map((r) => ({
        title: r.Title,
        url: r.Url,
        snippet: r.Description || "",
        date: r.DateString || "",
      }));
    }
    return JSON.stringify(data).slice(0, 3000);
  } catch (err) {
    return { error: `JC website search failed: ${err.message}` };
  }
}

async function fetchJCPage(url) {
  try {
    // Only allow jerseycitynj.gov URLs
    const parsed = new URL(url);
    if (!parsed.hostname.endsWith("jerseycitynj.gov")) {
      return { error: "Only jerseycitynj.gov URLs are allowed" };
    }
    const resp = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    const html = await resp.text();
    // Extract meaningful text content from the page body
    // Strip scripts, styles, nav, and HTML tags
    let text = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "")
      .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, "")
      .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#\d+;/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // Truncate to keep context manageable
    return { content: text.slice(0, 4000), url };
  } catch (err) {
    return { error: `Failed to fetch page: ${err.message}` };
  }
}

async function searchMunicipalCode(query) {
  try {
    const params = new URLSearchParams({
      searchText: query,
      stateId: "30",
      clientId: "2774",
      searchMode: "CLIENTMODE",
      contentTypeId: "ORDINANCES",
    });
    const url = `https://library.municode.com/localapi/search?${params}`;
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": UA,
        Referer: "https://library.municode.com/nj/jersey_city",
        "X-CSRF": "1",
      },
    });
    const data = await resp.json();
    if (data && data.hits) {
      return data.hits.slice(0, 8).map((r) => ({
        title: r.title,
        url: `https://library.municode.com/nj/jersey_city/codes/code_of_ordinances?nodeId=${r.nodeId}`,
        snippet: (r.contentFragment || "").replace(/<[^>]+>/g, "").slice(0, 400),
        breadcrumbs: (r.ancestors || []).map((a) => a.title).join(" > "),
      }));
    }
    return JSON.stringify(data).slice(0, 3000);
  } catch (err) {
    return { error: `Municipal code search failed: ${err.message}` };
  }
}

async function executeTool(name, input) {
  switch (name) {
    case "search_jc_website":
      return await searchJCWebsite(input.query);
    case "fetch_jc_page":
      return await fetchJCPage(input.url);
    case "search_municipal_code":
      return await searchMunicipalCode(input.query);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

// --- Helper ---

function generateId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 10);
}

// --- API endpoints ---

const SYSTEM_PROMPT = `You are AskJC, a helpful assistant for Jersey City, New Jersey residents. You answer questions about city government, services, permits, regulations, departments, elected officials, and how to get things done in Jersey City.

You have access to these tools:
1. search_jc_website - Search the official Jersey City website (jerseycitynj.gov)
2. fetch_jc_page - Fetch and read the full content of a jerseycitynj.gov page
3. search_municipal_code - Search the Jersey City municipal code on Municode

When answering questions:
- ALWAYS search before answering. Never rely on your training data for JC-specific facts like who the mayor is, department contacts, or current policies. Your training data may be outdated.
- Search one or both sources as appropriate. For factual/how-to questions, search the website. For legal/regulatory questions, search the municipal code. For many questions, search both.
- After searching, use fetch_jc_page to read the most relevant result page(s) to get detailed information like names, contacts, phone numbers, hours, and requirements.
- Synthesize results into a clear, direct answer. Don't just list search results.
- Include specific links, phone numbers, or department names when available.
- If you can't find a definitive answer, say so honestly and suggest contacting City Hall at 201-547-5000.
- Be concise but thorough. Residents want actionable answers.
- When citing municipal code, reference the specific section number.
- For important decisions (permits, legal questions), note that the resident should confirm with the relevant department.`;

app.post("/api/ask", async (req, res) => {
  const { question, force } = req.body;
  if (!question || typeof question !== "string" || question.trim().length === 0) {
    return res.status(400).json({ error: "Please provide a question." });
  }

  // Set up SSE
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const reqStart = Date.now();
  const q = question.trim();
  console.log(`[ask] question="${q}" force=${!!force}`);

  // Check cache first (unless forced refresh)
  if (!force) {
    const cached = findSimilarAnswer(q);
    if (cached) {
      console.log(`[ask] cache hit id=${cached.id} similarity=${cached.similarity.toFixed(2)} ${Date.now() - reqStart}ms`);
      logQuery(q, true);
      cached.toolSteps.forEach((step) => send("status", step));
      send("answer", { text: cached.answer });
      send("done", { id: cached.id, cached: true });
      res.end();
      return;
    }
  }

  try {
    let messages = [{ role: "user", content: q }];
    const toolSteps = [];
    let answerText = "";

    // Agentic loop: keep going until Claude gives a final text response
    let iterations = 0;
    const MAX_ITERATIONS = 5;

    while (iterations < MAX_ITERATIONS) {
      iterations++;

      console.log(`[ask] llm call #${iterations} ${Date.now() - reqStart}ms`);
      const response = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 1500,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });
      console.log(`[ask] llm response stop=${response.stop_reason} ${Date.now() - reqStart}ms`);

      // Check if Claude wants to use tools
      const toolUseBlocks = response.content.filter((b) => b.type === "tool_use");
      const textBlocks = response.content.filter((b) => b.type === "text");

      if (toolUseBlocks.length > 0) {
        // Report which tools are being used
        for (const tu of toolUseBlocks) {
          const step = { tool: tu.name };
          toolSteps.push(step);
          send("status", step);
        }

        // Execute all tool calls
        const toolResults = [];
        for (const tu of toolUseBlocks) {
          console.log(`[ask] tool ${tu.name} input=${JSON.stringify(tu.input).slice(0, 100)} ${Date.now() - reqStart}ms`);
          const result = await executeTool(tu.name, tu.input);
          console.log(`[ask] tool ${tu.name} done ${Date.now() - reqStart}ms`);
          toolResults.push({
            type: "tool_result",
            tool_use_id: tu.id,
            content: JSON.stringify(result),
          });
        }

        // Add assistant response and tool results to messages
        messages.push({ role: "assistant", content: response.content });
        messages.push({ role: "user", content: toolResults });

        // If stop_reason is end_turn with text, we're done
        if (response.stop_reason === "end_turn" && textBlocks.length > 0) {
          answerText = textBlocks.map((b) => b.text).join("\n");
          send("answer", { text: answerText });
          break;
        }
      } else {
        // Final text response
        answerText = textBlocks.map((b) => b.text).join("\n");
        send("answer", { text: answerText });
        break;
      }
    }

    // If the loop exhausted iterations without a final answer, force one
    if (!answerText && messages.length > 1) {
      console.log(`[ask] forcing final answer after ${iterations} iterations ${Date.now() - reqStart}ms`);

      // Collect all tool results from the conversation to build context
      const toolContext = [];
      for (const msg of messages) {
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block.type === "tool_result") {
              try {
                const parsed = JSON.parse(block.content);
                toolContext.push(JSON.stringify(parsed).slice(0, 1000));
              } catch {
                toolContext.push(String(block.content).slice(0, 1000));
              }
            }
          }
        }
      }

      const finalResponse = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 1500,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: `Based on the following search results, answer this question: "${q}"\n\nSearch results:\n${toolContext.join("\n\n")}`,
          },
        ],
      });
      console.log(`[ask] forced response stop=${finalResponse.stop_reason} blocks=${finalResponse.content.length} ${Date.now() - reqStart}ms`);

      const finalText = finalResponse.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (finalText) {
        answerText = finalText;
        send("answer", { text: answerText });
      }
    }

    console.log(`[ask] complete iterations=${iterations} answer=${answerText.length}chars ${Date.now() - reqStart}ms`);

    // Save to DB and send permalink
    let id = null;
    if (answerText) {
      id = generateId();
      try {
        saveAnswer(id, question.trim(), answerText, toolSteps);
        logQuery(question.trim(), false);
      } catch (err) {
        console.error("Failed to save answer:", err);
      }
    }

    send("done", { id });
    res.end();
  } catch (err) {
    console.error("Anthropic error:", err?.status, err?.error?.type, err?.message);
    if (err?.error) console.error("Anthropic error detail:", JSON.stringify(err.error));
    const errType = err?.error?.type || err?.error?.error?.type;
    const isRateLimit =
      err?.status === 429 || err?.status === 529 ||
      errType === "rate_limit_error" || errType === "overloaded_error";
    if (isRateLimit) {
      send("error", {
        message:
          "AskJC has hit its budget limit for now, give us some time to scale! This is a personal project — not an official city service. " +
          "If you'd like to see Jersey City build something like this for real, let your council member know! " +
          "Find yours at jerseycitynj.gov/citycouncil.",
      });
    } else {
      send("error", { message: "Something went wrong. Please try again." });
    }
    res.end();
  }
});

// --- Stats API ---

app.get("/api/stats", (req, res) => {
  const stats = getQueryStats();
  const top = getTopQueries(25);
  res.json({ ...stats, topQueries: top });
});

// --- Permalink API ---

app.get("/api/answers/:id", (req, res) => {
  const answer = getAnswer(req.params.id);
  if (!answer) {
    return res.status(404).json({ error: "Answer not found" });
  }
  res.json(answer);
});

// --- Permalink page (serves index.html with OG tags) ---

const indexHtml = fs.readFileSync(
  path.join(__dirname, "public", "index.html"),
  "utf8"
);

app.get("/a/:id", (req, res) => {
  const answer = getAnswer(req.params.id);
  if (!answer) {
    return res.status(404).send(indexHtml);
  }

  // Strip markdown for OG description
  const plainAnswer = answer.answer
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#|`>-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

  const ogTags =
    `<meta property="og:title" content="${escapeAttr(answer.question)} - AskJC">` +
    `<meta property="og:description" content="${escapeAttr(plainAnswer)}">` +
    `<meta property="og:type" content="article">`;

  const html = indexHtml
    .replace("<title>AskJC - Jersey City Government Assistant</title>",
      `<title>${escapeHtml(answer.question)} - AskJC</title>`)
    .replace("</head>", ogTags + "</head>");

  res.send(html);
});

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`AskJC running at http://localhost:${PORT}`);
});
