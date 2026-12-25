import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: false,
})

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const REPORT_CSS = `
* { box-sizing: border-box; }
html { font-size: 11pt; }
body {
  margin: 0;
  color: #1f2937;
  background: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
h1, h2, h3, h4, h5, h6 { color: #0f172a; line-height: 1.22; break-after: avoid; }
h1 { font-size: 24pt; margin: 0 0 0.6em; }
h2 { font-size: 16pt; margin: 1.4em 0 0.5em; padding-bottom: 0.2em; border-bottom: 1px solid #d1d5db; }
h3 { font-size: 13pt; margin: 1.2em 0 0.4em; }
h4 { font-size: 11.5pt; margin: 1em 0 0.35em; }
p { margin: 0 0 0.75em; }
a { color: #1d4ed8; text-decoration: none; }
a[href^="http"] { text-decoration: underline; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  color: #111827;
  background: #f3f4f6;
  padding: 0.1em 0.25em;
  border-radius: 3px;
}
pre {
  margin: 0.9em 0;
  padding: 12px 14px;
  color: #e5e7eb;
  background: #0f172a;
  border-radius: 6px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  break-inside: avoid;
}
pre code { color: inherit; background: transparent; padding: 0; font-size: 0.86em; }
blockquote {
  margin: 1em 0;
  padding: 0.5em 1em;
  color: #1e3a8a;
  background: #eff6ff;
  border-left: 3px solid #93c5fd;
  break-inside: avoid;
}
blockquote > :last-child { margin-bottom: 0; }
ul, ol { margin: 0 0 0.8em; padding-left: 1.5em; }
li { margin: 0.2em 0; }
li > p { margin-bottom: 0.35em; }
hr { border: 0; border-top: 1px solid #d1d5db; margin: 1.5em 0; }
table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 0.95em; }
thead { display: table-header-group; }
th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #f3f4f6; color: #0f172a; font-weight: 600; }
tr { break-inside: avoid; }
img { max-width: 100%; height: auto; }
input[type="checkbox"] { margin-right: 0.35em; }
`

export function markdownToHtml(markdownText, { title = '' } = {}) {
  const rendered = markdown.render(markdownText)
  const safeTitle = escapeHtml(title || 'Markdown document')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
${rendered}
</body>
</html>`
}
