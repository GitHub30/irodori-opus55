// Flag icons for the language menu, drawn on a 30 x 20 grid and without ids, so that a page can show one twice.

const svg = (body) => `<svg viewBox="0 0 30 20" aria-hidden="true" focusable="false">${body}</svg>`;
const f = (n) => +n.toFixed(2);

/** A five-pointed star at (cx, cy) of outer radius r, its first point turned `deg` degrees from straight up. */
function star(cx, cy, r, deg = 0) {
  const points = [];
  for (let i = 0; i < 10; i++) {
    const a = ((-90 + deg + i * 36) * Math.PI) / 180;
    const radius = i % 2 ? r * 0.381966 : r;
    points.push(`${f(cx + radius * Math.cos(a))} ${f(cy + radius * Math.sin(a))}`);
  }
  return `M${points.join('L')}Z`;
}

function unitedStates() {
  let stripes = '';
  for (let i = 0; i < 13; i += 2) stripes += `M0 ${f((i + 0.5) * (20 / 13))}h30`;
  let stars = '';
  for (let row = 0; row < 9; row++) {
    const y = f(((row + 1) * 10.77) / 10);
    const odd = row % 2 === 1;
    for (let j = 0; j < (odd ? 5 : 6); j++) stars += `M${f(odd ? j * 2 + 2 : j * 2 + 1)} ${y}h0`;
  }
  return svg(
    `<rect width="30" height="20" fill="#fff"/><path d="${stripes}" stroke="#b22234" stroke-width="${f(20 / 13)}"/>` +
      `<rect width="12" height="10.77" fill="#3c3b6e"/><path d="${stars}" stroke="#fff" stroke-width=".7" stroke-linecap="round"/>`,
  );
}

function china() {
  const small = [
    [10, 2],
    [12, 4],
    [12, 7],
    [10, 9],
  ];
  let d = star(5, 5, 3);
  for (const [x, y] of small) d += star(x, y, 1, (Math.atan2(5 - y, 5 - x) * 180) / Math.PI + 90);
  return svg(`<rect width="30" height="20" fill="#ee1c25"/><path d="${d}" fill="#ffde00"/>`);
}

function korea() {
  // The taegeuk: red over blue, its axis along the flag's diagonal; the trigrams 9.17 from the centre.
  const tilt = (Math.atan2(20, 30) * 180) / Math.PI;
  const bar = (y, broken) => (broken ? `M-2.5 ${y}h2.2M.3 ${y}h2.2` : `M-2.5 ${y}h5`);
  const trigram = (pattern, x, y, deg) =>
    `<path transform="translate(${f(x)} ${f(y)}) rotate(${f(deg)})" d="${pattern.map((b, i) => bar(f((i - 1) * 1.25), b)).join('')}"/>`;
  const ux = Math.cos((tilt * Math.PI) / 180) * 9.17;
  const uy = Math.sin((tilt * Math.PI) / 180) * 9.17;
  return svg(
    '<rect width="30" height="20" fill="#fff"/>' +
      `<g transform="translate(15 10) rotate(${f(tilt)})"><circle r="5" fill="#0047a0"/>` +
      '<path d="M-5 0A5 5 0 0 1 5 0A2.5 2.5 0 0 0 0 0A2.5 2.5 0 0 1-5 0Z" fill="#cd2e3a"/></g>' +
      '<g stroke="#000" stroke-width=".83">' +
      trigram([false, false, false], 15 - ux, 10 - uy, tilt - 90) +
      trigram([true, true, true], 15 + ux, 10 + uy, tilt - 90) +
      trigram([true, false, true], 15 + ux, 10 - uy, 90 - tilt) +
      trigram([false, true, false], 15 - ux, 10 + uy, 90 - tilt) +
      '</g>',
  );
}

export const FLAGS = {
  ja: svg('<rect width="30" height="20" fill="#fff"/><circle cx="15" cy="10" r="6" fill="#bc002d"/>'),
  en: unitedStates(),
  zh: china(),
  ko: korea(),
  vi: svg(`<rect width="30" height="20" fill="#da251d"/><path d="${star(15, 10, 6)}" fill="#ffcd00"/>`),
};
