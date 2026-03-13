const form = document.getElementById("search-form");
const input = document.getElementById("question");
const submitBtn = document.getElementById("submit-btn");
const resultsDiv = document.getElementById("results");
const statusArea = document.getElementById("status-area");
const answerArea = document.getElementById("answer-area");
const appDiv = document.getElementById("app");
const clearBtn = document.getElementById("clear-btn");

const toolLabels = {
  search_jc_website: "Searching city website",
  fetch_jc_page: "Reading page",
  search_municipal_code: "Searching municipal code",
};

// --- Clear button ---

if (clearBtn) {
  input.addEventListener("input", () => {
    clearBtn.classList.toggle("hidden", input.value.length === 0);
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    clearBtn.classList.add("hidden");
    input.focus();
  });
}

// --- Permalink detection on load ---

const permalinkMatch = window.location.pathname.match(/^\/a\/([a-z0-9]+)$/i);
if (permalinkMatch) {
  loadPermalink(permalinkMatch[1]);
}

async function loadPermalink(id) {
  appDiv.classList.remove("centered");
  appDiv.classList.add("top");
  resultsDiv.classList.remove("hidden");
  statusArea.innerHTML = "";
  answerArea.innerHTML =
    '<div class="loading-placeholder" style="width:100%"></div>' +
    '<div class="loading-placeholder"></div>';

  try {
    const resp = await fetch(`/api/answers/${id}`);
    if (!resp.ok) {
      answerArea.innerHTML = '<div class="error-message">This answer was not found.</div>';
      return;
    }
    const data = await resp.json();

    input.value = data.question;
    if (clearBtn) clearBtn.classList.remove("hidden");

    // Show tool steps (all done)
    data.toolSteps.forEach((step) => {
      const label = toolLabels[step.tool] || step.tool;
      statusArea.innerHTML +=
        `<span class="status-item done">${label}</span>`;
    });

    answerArea.innerHTML = markdownToHtml(data.answer);
    addActionButtons(id, true);
  } catch {
    answerArea.innerHTML = '<div class="error-message">Failed to load this answer.</div>';
  }
}

// --- Example buttons ---

document.querySelectorAll(".example-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    input.value = btn.textContent;
    form.dispatchEvent(new Event("submit"));
  });
});

// --- Form submit ---

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const question = input.value.trim();
  if (!question) return;
  askQuestion(question, false);
});

async function askQuestion(question, force) {
  // Move layout to top
  appDiv.classList.remove("centered");
  appDiv.classList.add("top");

  // Reset UI
  resultsDiv.classList.remove("hidden");
  statusArea.innerHTML = "";
  answerArea.innerHTML =
    '<div class="loading-placeholder" style="width:100%"></div>' +
    '<div class="loading-placeholder"></div>' +
    '<div class="loading-placeholder"></div>';
  submitBtn.disabled = true;
  submitBtn.textContent = "Thinking...";

  try {
    const resp = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, force }),
    });

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop(); // keep incomplete line

      let eventName = null;
      for (const line of lines) {
        if (line.startsWith("event: ")) {
          eventName = line.slice(7);
        } else if (line.startsWith("data: ") && eventName) {
          const data = JSON.parse(line.slice(6));
          handleEvent(eventName, data);
          eventName = null;
        }
      }
    }
  } catch (err) {
    answerArea.innerHTML = `<div class="error-message">Failed to get an answer. Please try again.</div>`;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Ask";
  }
}

// --- SSE event handling ---

function handleEvent(event, data) {
  if (event === "status") {
    const label = toolLabels[data.tool] || data.tool;
    const id = `status-${Date.now()}`;
    statusArea.innerHTML +=
      `<span class="status-item" id="${id}">` +
      `<span class="spinner"></span>${label}</span>`;
    setTimeout(() => {
      const el = document.getElementById(id);
      if (el) el.classList.add("done");
    }, 2000);
  } else if (event === "answer") {
    answerArea.innerHTML = markdownToHtml(data.text);
  } else if (event === "error") {
    answerArea.innerHTML = `<div class="error-message">${escapeHtml(data.message)}</div>`;
  } else if (event === "done") {
    statusArea.querySelectorAll(".status-item").forEach((el) => el.classList.add("done"));
    if (data.id) {
      window.history.replaceState(null, "", `/a/${data.id}`);
      addActionButtons(data.id, data.cached);
    }
  }
}

// --- Action buttons ---

function addActionButtons(id, cached) {
  const existing = document.querySelector(".action-buttons");
  if (existing) existing.remove();

  const wrap = document.createElement("div");
  wrap.className = "action-buttons";

  // Copy link
  const shareBtn = document.createElement("button");
  shareBtn.className = "share-btn";
  shareBtn.textContent = "Copy link";
  shareBtn.addEventListener("click", () => {
    const url = `${window.location.origin}/a/${id}`;
    navigator.clipboard.writeText(url).then(() => {
      shareBtn.textContent = "Copied!";
      setTimeout(() => (shareBtn.textContent = "Copy link"), 2000);
    });
  });
  wrap.appendChild(shareBtn);

  // Refresh button — always show, but label differently if cached
  const refreshBtn = document.createElement("button");
  refreshBtn.className = "share-btn refresh-btn";
  refreshBtn.textContent = cached ? "Get a fresh answer" : "Try again";
  refreshBtn.addEventListener("click", () => {
    const question = input.value.trim();
    if (!question) return;
    askQuestion(question, true);
  });
  wrap.appendChild(refreshBtn);

  answerArea.appendChild(wrap);
}

// --- Markdown to HTML ---

function markdownToHtml(md) {
  // Extract tables before escaping, since we need raw pipe characters
  const tablePlaceholders = [];
  md = md.replace(/((?:^\|.+\|[ ]*\n?)+)/gm, (match) => {
    const rows = match.trim().split("\n").filter((r) => r.trim());
    if (rows.length < 2) return match;

    let sepIndex = rows.findIndex((r) => /^\|[\s:|-]+\|$/.test(r.trim()));
    if (sepIndex < 0) sepIndex = 1;

    const parseRow = (row) =>
      row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

    const headers = parseRow(rows[sepIndex - 1] || rows[0]);
    const dataRows = rows
      .filter((_, i) => i !== sepIndex && i !== sepIndex - 1)
      .map(parseRow);

    let table = '<div class="table-wrap"><table><thead><tr>';
    headers.forEach((h) => (table += `<th>${escapeHtml(h)}</th>`));
    table += "</tr></thead><tbody>";
    dataRows.forEach((row) => {
      table += "<tr>";
      row.forEach((cell) => {
        let c = escapeHtml(cell).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        table += `<td>${c}</td>`;
      });
      table += "</tr>";
    });
    table += "</tbody></table></div>";

    const placeholder = `%%TABLE_${tablePlaceholders.length}%%`;
    tablePlaceholders.push(table);
    return "\n" + placeholder + "\n";
  });

  let html = escapeHtml(md);

  html = html.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^## (.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>'
  );
  html = html.replace(
    /(?<!")(?<!')(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener">$1</a>'
  );
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>");
  html = html.replace(/^[-*] (.+)$/gm, "<li>$1</li>");
  html = html.replace(/((?:<li>.*<\/li>\n?)+)/g, "<ul>$1</ul>");
  html = html.replace(/^\d+\. (.+)$/gm, "<li>$1</li>");
  html = html.replace(/\n\n/g, "</p><p>");
  html = "<p>" + html + "</p>";
  html = html.replace(/<p>\s*<\/p>/g, "");
  html = html.replace(/<p>(<h3>)/g, "$1");
  html = html.replace(/(<\/h3>)<\/p>/g, "$1");
  html = html.replace(/<p>(<ul>)/g, "$1");
  html = html.replace(/(<\/ul>)<\/p>/g, "$1");
  html = html.replace(/<p>(<blockquote>)/g, "$1");
  html = html.replace(/(<\/blockquote>)<\/p>/g, "$1");

  tablePlaceholders.forEach((table, i) => {
    html = html.replace(`%%TABLE_${i}%%`, table);
    html = html.replace(`<p>${table}`, table);
    html = html.replace(`${table}</p>`, table);
  });

  return html;
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}
