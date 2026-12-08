/** Inline SVG icons from the design reference. */
const svg = (body: string, extra = 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"') =>
  `<svg viewBox="0 0 24 24" ${extra}>${body}</svg>`;

export const ICON = {
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  rewind: svg('<path d="M3 12a9 9 0 1 0 2.6-6.3L3 8"/><path d="M3 3v5h5"/>'),
  usage: svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  spark: svg('<path d="M12 2.8 14.2 9.8 21.2 12l-7 2.2-2.2 7-2.2-7L2.8 12l7-2.2L12 2.8Z"/>'),
  sparkFull: svg('<path d="M12 2.8 14.2 9.8 21.2 12l-7 2.2-2.2 7-2.2-7L2.8 12l7-2.2L12 2.8Z"/><path d="m18.5 3 .7 2.2 2.2.7-2.2.7-.7 2.2-.7-2.2-2.2-.7 2.2-.7.7-2.2Z" opacity=".72"/>'),
  user: svg('<circle cx="12" cy="8" r="3.5"/><path d="M4.5 20c.5-4 3-6 7.5-6s7 2 7.5 6"/>'),
  terminal: svg('<path d="m4 5 6 6-6 6M12 17h8"/>'),
  question: svg('<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4.2 1.8c-1.1 1-1.7 1.2-1.7 2.7M12 17h.01"/>'),
  check: svg('<path d="m5 12 4 4L19 6"/>', 'fill="none" stroke="currentColor" stroke-width="2"'),
  chevron: svg('<path d="m7 10 5 5 5-5"/>'),
  overview: svg('<path d="M4 5h16v14H4zM8 9h8M8 13h6"/>'),
  draft: svg('<path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5"/>'),
  star: svg('<path d="m12 3 2 6 6 3-6 2-2 7-2-7-6-2 6-3 2-6Z"/>'),
  database: svg('<ellipse cx="12" cy="5.5" rx="7.5" ry="2.8"/><path d="M4.5 5.5v6.5c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8V5.5"/><path d="M4.5 12v6.5c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8V12"/>'),
  shield: svg('<path d="M12 3 4 6v5c0 5 3.5 8 8 10 4.5-2 8-5 8-10V6l-8-3Z"/><path d="m8.5 12 2.2 2.2 4.8-5"/>'),
  file: svg('<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h5"/>', 'fill="none" stroke="currentColor" stroke-width="1.7"'),
  layers: svg('<path d="m3 7 9-4 9 4-9 4-9-4Z"/><path d="m3 12 9 4 9-4M3 17l9 4 9-4"/>'),
  eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
  plan: svg('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
  read: svg('<path d="M4 4h16v16H4zM8 8h8M8 12h8M8 16h5"/>', 'fill="none" stroke="currentColor" stroke-width="1.7"'),
  edit: svg('<path d="M4 4h16v16H4zM8 8h5M8 12h8M8 16h4M17 7v6m-3-3h6"/>', 'fill="none" stroke="currentColor" stroke-width="1.7"'),
};
