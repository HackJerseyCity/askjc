const form = document.getElementById("search-form");
const input = document.getElementById("question");
const submitBtn = document.getElementById("submit-btn");
const resultsDiv = document.getElementById("results");
const statusArea = document.getElementById("status-area");
const answerArea = document.getElementById("answer-area");
const appDiv = document.getElementById("app");

// Example buttons
document.querySelectorAll(".example-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    input.value = btn.textContent;
    form.dispatchEvent(new Event("submit"));
  });
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = input.value.trim();
  if (!question) return;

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
      body: JSON.stringify({ question }),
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
});

const toolLabels = {
  search_jc_website: "Searching jerseycitynj.gov",
  fetch_jc_page: "Reading page",
  search_municipal_code: "Searching municipal code",
};

function handleEvent(event, data) {
  if (event === "status") {
    const label = toolLabels[data.tool] || data.tool;
    const id = `status-${Date.now()}`;
    // For page fetches, show a shortened URL
    let queryDisplay = data.query;
    if (data.query && data.query.startsWith("http")) {
      try { queryDisplay = new URL(data.query).pathname.split("/").pop() || data.query; } catch {}
    }
    statusArea.innerHTML +=
      `<span class="status-item" id="${id}">` +
      `<span class="spinner"></span>${label}${queryDisplay ? ` for "${queryDisplay}"` : ""}</span>`;
    // Mark done after a beat (the real "done" comes when the answer arrives)
    setTimeout(() => {
      const el = document.getElementById(id);
      if (el) el.classList.add("done");
    }, 2000);
  } else if (event === "answer") {
    answerArea.innerHTML = markdownToHtml(data.text);
  } else if (event === "error") {
    answerArea.innerHTML = `<div class="error-message">${escapeHtml(data.message)}</div>`;
  } else if (event === "done") {
    // Mark all statuses as done
    statusArea.querySelectorAll(".status-item").forEach((el) => el.classList.add("done"));
  }
}

// Minimal markdown to HTML (handles common patterns)
function markdownToHtml(md) {
  // Extract tables before escaping, since we need raw pipe characters
  const tablePlaceholders = [];
  md = md.replace(/((?:^\|.+\|[ ]*\n?)+)/gm, (match) => {
    const rows = match.trim().split("\n").filter((r) => r.trim());
    // Need at least a header + separator + one data row
    if (rows.length < 2) return match;

    // Find the separator row (contains only |, -, :, spaces)
    let sepIndex = rows.findIndex((r) => /^\|[\s:|-]+\|$/.test(r.trim()));
    if (sepIndex < 0) sepIndex = 1; // assume second row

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
        // Allow bold in cells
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

  // Headers
  html = html.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^## (.+)$/gm, "<h3>$1</h3>");

  // Bold
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

  // Italic
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");

  // Links - [text](url)
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>'
  );

  // Bare URLs
  html = html.replace(
    /(?<!")(?<!')(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noopener">$1</a>'
  );

  // Inline code
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");

  // Blockquotes
  html = html.replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>");

  // Unordered lists
  html = html.replace(/^[-*] (.+)$/gm, "<li>$1</li>");
  html = html.replace(/((?:<li>.*<\/li>\n?)+)/g, "<ul>$1</ul>");

  // Ordered lists
  html = html.replace(/^\d+\. (.+)$/gm, "<li>$1</li>");

  // Paragraphs (double newline)
  html = html.replace(/\n\n/g, "</p><p>");
  html = "<p>" + html + "</p>";

  // Clean up empty paragraphs
  html = html.replace(/<p>\s*<\/p>/g, "");
  html = html.replace(/<p>(<h3>)/g, "$1");
  html = html.replace(/(<\/h3>)<\/p>/g, "$1");
  html = html.replace(/<p>(<ul>)/g, "$1");
  html = html.replace(/(<\/ul>)<\/p>/g, "$1");
  html = html.replace(/<p>(<blockquote>)/g, "$1");
  html = html.replace(/(<\/blockquote>)<\/p>/g, "$1");

  // Restore tables
  tablePlaceholders.forEach((table, i) => {
    html = html.replace(`%%TABLE_${i}%%`, table);
    // Clean up paragraph wrapping around tables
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
