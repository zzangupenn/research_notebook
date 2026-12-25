import matter from 'gray-matter';

const disabledJavaScript = { parse() { throw new Error('Executable front matter is not supported. Use YAML or JSON metadata.'); } };
const parserOptions = options => ({ ...options, engines: { ...options?.engines, javascript: disabledJavaScript, js: disabledJavaScript } });

// gray-matter's default cache retains every full input indefinitely and shares
// mutable metadata between parses. Live document versions must stay independent.
// Its built-in JavaScript engine also evaluates note text. Never enable it for
// API previews, uploaded/imported files, templates, settings, or saved history.
function markdown(input, options) { return matter(input, parserOptions(options)); }
markdown.stringify = (input, data, options) => matter.stringify(input, data, parserOptions(options));

export default markdown;
