// Minimal GitHub-flavored Markdown renderer.
//
// Renders markdown to DOM nodes via the safe DOM API (createElement /
// textContent) — NEVER innerHTML — so user-supplied content can't
// inject scripts or markup. This is what the chat streaming pipeline
// calls once per animation frame to redraw the response bubble and
// each thinking-panel row from its accumulated text.
//
// What we support:
//   - ATX headings    # H1, ## H2, ... ###### H6
//   - Fenced code     ```lang\n...\n```
//   - Inline code     `code`
//   - Bold            **text**  or  __text__
//   - Italic          *text*   or  _text_
//   - Links           [label](https://...)    (http(s) + relative only)
//   - Blockquote      > ...
//   - Unordered list  - item  /  * item  /  + item
//   - Ordered list    1. item
//   - Horizontal rule ---  /  ***  /  ___
//   - GFM tables      | h1 | h2 |\n|---|---|  (separator is the tell)
//   - Paragraphs      (anything else)
//
// Streaming friendliness: the parser tolerates *incomplete* markdown
// gracefully. An unclosed ** falls through to literal text, an
// unclosed ``` still renders a code block with whatever lines have
// arrived so far, and a half-written table gets a paragraph instead
// of a table. That way, mid-stream re-renders never produce broken
// markup or get stuck waiting for a closer that may be many tokens
// away.

(function () {
  // --- Inline parser -------------------------------------------------------
  // Walks `text` left-to-right, emitting DOM children into `parent`.
  // Anything that doesn't match a known pattern is emitted as a
  // text node — including partial markers like `**` with no closing
  // `**`, which we deliberately fall through to literal text so
  // streaming responses don't render half-finished formatting.
  function appendInline(parent, text) {
    if (!text) return;

    let i = 0;
    let buf = '';

    function flushBuf() {
      if (buf) {
        parent.appendChild(document.createTextNode(buf));
        buf = '';
      }
    }

    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];

      // Inline code: `code` — backtick to next backtick. We don't try
      // to support multi-backtick fences in inline contexts; LLM
      // output rarely uses them.
      if (ch === '`') {
        const end = text.indexOf('`', i + 1);
        if (end > i) {
          flushBuf();
          const code = document.createElement('code');
          code.textContent = text.slice(i + 1, end);
          parent.appendChild(code);
          i = end + 1;
          continue;
        }
        // No closing backtick — fall through to literal.
      }

      // Bold: **text** or __text__
      if ((ch === '*' && next === '*') || (ch === '_' && next === '_')) {
        const marker = ch + ch;
        const end = text.indexOf(marker, i + 2);
        if (end > i + 1) {
          flushBuf();
          const strong = document.createElement('strong');
          appendInline(strong, text.slice(i + 2, end));
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
        // No closing marker — fall through to literal.
      }

      // Italic: *text* or _text_
      if (ch === '*' || ch === '_') {
        const end = text.indexOf(ch, i + 1);
        if (end > i && end !== i + 1) {
          // Avoid empty italics like * * and don't consume adjacent
          // markers that the bold rule above would have eaten.
          flushBuf();
          const em = document.createElement('em');
          appendInline(em, text.slice(i + 1, end));
          parent.appendChild(em);
          i = end + 1;
          continue;
        }
        // No closing marker — fall through to literal.
      }

      // Link: [label](url) — only http(s), mailto, and root-relative
      // paths become clickable; anything else (e.g. javascript:) is
      // rendered as plain text with the URL shown for safety.
      if (ch === '[') {
        const closeBracket = text.indexOf(']', i + 1);
        if (
          closeBracket > i &&
          text[closeBracket + 1] === '(' &&
          closeBracket - i <= 200 // sanity cap on label length
        ) {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket) {
            const label = text.slice(i + 1, closeBracket);
            const href = text.slice(closeBracket + 2, closeParen).trim();
            flushBuf();
            const a = document.createElement('a');
            a.textContent = label;
            if (
              /^https?:\/\//i.test(href) ||
              /^mailto:/i.test(href) ||
              href.startsWith('/') ||
              href.startsWith('#')
            ) {
              a.href = href;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
            } else {
              // Unsafe scheme — keep it as text, surface the URL.
              a.textContent = `${label} (${href})`;
              a.removeAttribute('href');
            }
            parent.appendChild(a);
            i = closeParen + 1;
            continue;
          }
        }
      }

      buf += ch;
      i++;
    }

    flushBuf();
  }

  // --- Block helpers -------------------------------------------------------

  function isHorizontalRule(line) {
    // ---  /  ***  /  ___
    return /^(\s*([-*_])\s*){3,}\s*$/.test(line);
  }

  function isTableSeparator(line) {
    // | --- | :---: | ---: |
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function parseTableRow(line) {
    let s = line.trim();
    // Strip leading/trailing pipe so we don't get empty cells from
    // `| a | b |` → ['a', 'b'] rather than ['', 'a', 'b', ''].
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function isBlockStart(line) {
    if (line.startsWith('```')) return true;
    if (isHorizontalRule(line)) return true;
    if (/^#{1,6}\s+/.test(line)) return true;
    if (line.startsWith('> ')) return true;
    if (/^\s*[-*+]\s+/.test(line)) return true;
    if (/^\s*\d+\.\s+/.test(line)) return true;
    return false;
  }

  // --- Public entry point --------------------------------------------------

  // Returns a DocumentFragment containing the rendered markdown.
  // Empty / null input -> empty fragment.
  function render(markdown) {
    const fragment = document.createDocumentFragment();
    if (!markdown) return fragment;

    const lines = markdown.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // --- Fenced code block ---------------------------------------------
      if (line.startsWith('```')) {
        const lang = line.slice(3).trim();
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        // If the fence never closes (common mid-stream), still emit
        // whatever we have so the user sees the code as it types.
        if (i < lines.length) i++;

        const pre = document.createElement('pre');
        pre.className = 'md-pre';
        const code = document.createElement('code');
        if (lang) code.className = `language-${lang}`;
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        fragment.appendChild(pre);
        continue;
      }

      // --- Horizontal rule -----------------------------------------------
      if (isHorizontalRule(line)) {
        fragment.appendChild(document.createElement('hr'));
        i++;
        continue;
      }

      // --- Heading -------------------------------------------------------
      const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (h) {
        const level = h[1].length;
        const heading = document.createElement(`h${level}`);
        heading.className = `md-h${level}`;
        appendInline(heading, h[2]);
        fragment.appendChild(heading);
        i++;
        continue;
      }

      // --- Blockquote ----------------------------------------------------
      if (line.startsWith('> ')) {
        const quoteLines = [];
        while (i < lines.length && lines[i].startsWith('> ')) {
          quoteLines.push(lines[i].slice(2));
          i++;
        }
        const bq = document.createElement('blockquote');
        bq.className = 'md-blockquote';
        appendInline(bq, quoteLines.join('\n'));
        fragment.appendChild(bq);
        continue;
      }

      // --- GFM table -----------------------------------------------------
      // The separator row (line 2) is what makes this a table — we
      // peek ahead exactly one line, so a lone `| a | b |` with no
      // separator stays a paragraph. That matches GitHub's behavior
      // and avoids misclassifying pipe characters in normal prose.
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headerCells = parseTableRow(line);
        i += 2; // skip header + separator
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          bodyRows.push(parseTableRow(lines[i]));
          i++;
        }

        const table = document.createElement('table');
        table.className = 'md-table';
        const thead = document.createElement('thead');
        const trHead = document.createElement('tr');
        for (const cell of headerCells) {
          const th = document.createElement('th');
          appendInline(th, cell);
          trHead.appendChild(th);
        }
        thead.appendChild(trHead);
        table.appendChild(thead);

        if (bodyRows.length) {
          const tbody = document.createElement('tbody');
          for (const row of bodyRows) {
            const tr = document.createElement('tr');
            for (const cell of row) {
              const td = document.createElement('td');
              appendInline(td, cell);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
          table.appendChild(tbody);
        }
        fragment.appendChild(table);
        continue;
      }

      // --- Unordered list -----------------------------------------------
      if (/^\s*[-*+]\s+/.test(line)) {
        const ul = document.createElement('ul');
        ul.className = 'md-ul';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInline(li, lines[i].replace(/^\s*[-*+]\s+/, ''));
          ul.appendChild(li);
          i++;
        }
        fragment.appendChild(ul);
        continue;
      }

      // --- Ordered list -------------------------------------------------
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = document.createElement('ol');
        ol.className = 'md-ol';
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.appendChild(li);
          i++;
        }
        fragment.appendChild(ol);
        continue;
      }

      // --- Blank line ---------------------------------------------------
      if (line.trim() === '') {
        i++;
        continue;
      }

      // --- Paragraph (greedy until next blank or block boundary) --------
      const paraLines = [line];
      i++;
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !isBlockStart(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      const p = document.createElement('p');
      p.className = 'md-p';
      // Paragraphs in markdown are single-line-joined (a soft break);
      // we use a space rather than a newline so the rendered text
      // flows naturally.
      appendInline(p, paraLines.join(' '));
      fragment.appendChild(p);
    }

    return fragment;
  }

  // Expose on window for chat.js.
  window.synapseMarkdown = { render };
})();
