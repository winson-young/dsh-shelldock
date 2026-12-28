// Decorative 20-unit glyphs. Only these static paths enter CSS; filenames are lookup keys only.
// [theme token, SVG path, extensions, optional solid fill]
const icons = {
  folder: ['warn', 'M1 5Q1 3 3 3H8L10 5H17Q19 5 19 7V8H1ZM1 9H19V15Q19 17 17 17H3Q1 17 1 15Z', '', true],
  file: ['muted', 'M4 2H12L16 6V18H4ZM12 2V6H16'],
  link: ['accent2', 'M8 7L11 4A3.54 3.54 0 0 1 16 9L13 12M12 13L9 16A3.54 3.54 0 0 1 4 11L7 8M7 13L13 7'],
  broken: ['danger', 'M11 5L12 4A3 3 0 0 1 16 8L15 9M9 15L8 16A3 3 0 0 1 4 12L5 11M3 3L17 17M7 2V4M2 7H4M13 16V18M16 13H18'],
  text: ['text', 'M4 2H16V18H4ZM7 6H13M7 10H13M7 14H11', 'txt text rtf rst properties'],
  readme: ['accent2', 'M2 4Q6 2 10 5Q14 2 18 4V16Q14 14 10 17Q6 14 2 16ZM10 5V17'],
  markdown: ['accent2', 'M1 5H19V15H1ZM4 12V8L6.5 10.5L9 8V12M14 8V12M12 10L14 12L16 10', 'md mdx markdown'],
  log: ['muted', 'M3 4H4M8 4H17M3 9H4M8 9H17M3 14H4M8 14H12M15 17L18 14L15 11', 'log out trace'],
  config: ['accent', 'M2 4H5M9 4H18M2 10H11M15 10H18M2 16H5M9 16H18M5 2V6H9V2ZM11 8V12H15V8ZM5 14V18H9V14Z', 'ini cfg conf config cnf toml yml yaml env service socket rules plist editorconfig rc'],
  json: ['warn', 'M7 2Q4 2 5 7Q5 10 2 10Q5 10 5 13Q4 18 7 18M13 2Q16 2 15 7Q15 10 18 10Q15 10 15 13Q16 18 13 18M10 8V8.2M10 12V12.2', 'json jsonc json5 jsonl ndjson geojson'],
  shell: ['accent', 'M2 3H18V17H2ZM5 7L8 10L5 13M11 13H15', 'sh bash zsh ksh fish ps1 cmd bat'],
  code: ['accent2', 'M6 5L1.5 10L6 15M14 5L18.5 10L14 15M12 3L8 17', 'c cc cpp h hpp cs java kt kts scala swift rb rs lua pl pm dart r ex exs groovy asm'],
  markup: ['warn', 'M3 2H17L15.5 16L10 18L4.5 16ZM13 6H7L7.5 10H12.5L12 13L10 14L8 13', 'html htm xhtml'],
  xml: ['warn', 'M6 6L2 10L6 14M14 6L18 10L14 14M10 5V11M10 15V15.2', 'xml xsl xsd rss atom'],
  css: ['accent2', 'M8 3L5 17M15 3L12 17M3 7H18M2 13H17', 'css scss sass less styl'],
  javascript: ['warn', 'M3 5H8V13C8 17 2 17 2 13M17 6C14 3 10 6 12 9L16 11C19 13 15 18 11 15', 'js cjs mjs jsx'],
  typescript: ['accent2', 'M2 5H9M5.5 5V16M17 6C14 3 10 6 12 9L16 11C19 13 15 18 11 15', 'ts tsx cts mts'],
  vue: ['accent', 'M0 3H4L10 13L16 3H20L10 19ZM6 3H9L10 5L11 3H14L10 10Z', 'vue', true],
  python: ['accent2', 'M3 16V5H6A3 3 0 0 1 6 11H3M12 8L15 14M18 8L14 17H12', 'py pyw pyi ipynb'],
  php: ['file-violet', 'M1 15L3 6H5Q8 6 6 11Q5 12 2 12M8 14L10 3M9 8H12L11 13M13 15L15 6H17Q20 6 18 11Q17 12 14 12', 'php php3 php4 php5 php7 php8 phtml phar'],
  go: ['accent2', 'M9 6C2 1 0 19 9 14V10H6M15 8A3 3.5 0 1 0 15.1 8Z', 'go'],
  git: ['warn', 'M5 7A2 2 0 1 0 4.99 7M5 13A2 2 0 1 0 5.01 13M15 7A2 2 0 1 0 14.99 7M5 7V13M15 7Q15 11 10 11Q5 11 5 14'],
  container: ['accent2', 'M2 5L10 2L18 5V15L10 18L2 15ZM2 5L10 8L18 5M10 8V18M6 4L14 7V11'],
  package: ['warn', 'M2 6L5 2H15L18 6V17H2ZM2 6H18M8 10H12', 'deb rpm apk whl jar war vsix'],
  archive: ['file-violet', 'M3 3H17V17H3ZM3 6H17M9 7H10V9H11V11H9V14H11V11', 'zip 7z rar tar gz tgz gzip zst xz bz bz2 tbz tbz2 txz lz lz4 lzma cab iso br'],
  database: ['accent2', 'M3 5A7 3 0 1 0 17 5A7 3 0 1 0 3 5M3 5V15A7 3 0 0 0 17 15V5M3 10A7 3 0 0 0 17 10', 'sql db db3 sqlite sqlite3 mdb dump dbf'],
  key: ['warn', 'M9 11A5 5 0 1 1 11 13L6 18H2V14H5V11ZM14 6V6.2', 'key pem crt cer csr p12 pfx pub der jks ppk'],
  lock: ['muted', 'M4 8H16V17H4ZM6 8V6A4 4 0 0 1 14 6V8M10 12V14', 'lock lck'],
  image: ['accent', 'M2 3H18V17H2ZM2 15L7 10L11 14L14 11L18 15M13 6A1.5 1.5 0 1 0 13.01 6', 'png jpg jpeg bmp webp gif ico tif tiff heic avif psd raw'],
  vector: ['accent', 'M2 5H18M3 5Q4 15 10 15Q16 15 17 5M1 3H5V7H1ZM15 3H19V7H15ZM8 13H12V17H8Z', 'svg svgz ai eps'],
  audio: ['file-violet', 'M8 14V5L17 3V12M8 14A3 2.5 0 1 0 8 14.1M17 12A3 2.5 0 1 0 17 12.1', 'mp3 wav flac aac ogg m4a opus wma'],
  video: ['danger', 'M2 4H13V16H2ZM13 8L18 5V15L13 12Z', 'mp4 mov avi mkv m4v webm mpg mpeg flv wmv'],
  font: ['file-violet', 'M2 16L7 3L12 16M4 11H10M13 10Q18 8 18 12V16M18 12Q11 12 14 16H18', 'woff woff2 otf ttf eot'],
  pdf: ['danger', 'M3 15V5H5A2.5 2.5 0 0 1 5 10H3M10 5H11Q15 10 11 15H10ZM16 15V5H19M16 10H18', 'pdf'],
  document: ['accent2', 'M4 2H16V18H4ZM6.5 7L8 13L10 9L12 13L13.5 7', 'doc docx odt pages'],
  sheet: ['accent', 'M2 3H18V17H2ZM2 8H18M2 12H18M8 8V17', 'xls xlsx ods csv tsv numbers'],
  slides: ['warn', 'M2 3H18V14H2ZM10 14V18M7 18H13M7 10V8M10 10V6M13 10V9', 'ppt pptx odp keynote'],
  binary: ['muted', 'M5 5H15V15H5ZM8 8H12V12H8ZM8 2V5M12 2V5M8 15V18M12 15V18M2 8H5M2 12H5M15 8H18M15 12H18', 'bin exe dll so dylib lib obj o a wasm class pyc'],
};

const byExtension = new Map();
for (const [id, [, , extensions]] of Object.entries(icons)) {
  if (extensions) for (const ext of extensions.split(' ')) byExtension.set(ext, id);
}
const special = new Map([
  ['makefile', 'shell'], ['.bashrc', 'shell'], ['.zshrc', 'shell'], ['.profile', 'shell'], ['.bash_profile', 'shell'],
  ['.gitignore', 'git'], ['.gitconfig', 'git'], ['.gitattributes', 'git'], ['.gitmodules', 'git'],
  ['package.json', 'package'], ['composer.json', 'package'], ['go.mod', 'package'], ['cargo.toml', 'package'],
  ['package-lock.json', 'lock'], ['pnpm-lock.yaml', 'lock'], ['go.sum', 'lock'],
  ['authorized_keys', 'key'], ['known_hosts', 'key'], ['id_rsa', 'key'], ['id_ed25519', 'key'],
  ['nginx.conf', 'config'], ['sshd_config', 'config'], ['ssh_config', 'config'], ['.htaccess', 'config'],
  ['.dockerignore', 'container'], ['license', 'text'], ['changelog', 'text'],
]);

/** A visual hint only: never follow links, inspect contents or change file actions. */
export function fileIconKind(name, type, broken = false) {
  if (type === 'directory') return 'folder';
  if (type === 'symlink' || broken) return broken ? 'broken' : 'link';
  const lower = String(name ?? '').toLowerCase();
  const exact = special.get(lower);
  if (exact) return exact;
  if (/^readme(?:\.[^.]+)*\.(?:md|mdx|markdown|rst|txt)$/.test(lower) || lower === 'readme') return 'readme';
  if (/^\.env(?:\.|$)/.test(lower)) return 'config';
  if (/^(?:dockerfile|containerfile)(?:\.|$)|^(?:docker-)?compose(?:\.[^.]+)*\.ya?ml$/.test(lower)) return 'container';
  if (/\.log\.\d+$/.test(lower)) return 'log';
  const dot = lower.lastIndexOf('.');
  return dot < 0 ? 'file' : byExtension.get(lower.slice(dot + 1)) || 'file';
}

// One shared mask per kind, not an SVG subtree per row. No remote assets or fonts.
export const FILE_ICON_STYLE = Object.entries(icons).map(([id, [tone, path, , solid]]) => {
  const paint = solid ? 'fill="black"' : 'fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path ${paint} d="${path}"/></svg>`;
  return `.sd-root [data-file-icon="${id}"]::before { background-color:var(--sd-${tone}); mask-image:url("data:image/svg+xml,${encodeURIComponent(svg)}"); }`;
}).join('\n');
