// How much of a known script a transcript says, for the end-to-end tests (desktop/scripts/e2e-linux.mjs).

/** Lower case, no accents or punctuation: the words to compare. */
export function words(text) {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9ñ\s]/g, " ")
    .split(/\s+/).filter(Boolean);
}

/**
 * Share of the script's words the transcript says in the same order (longest common subsequence), overall and per
 * script turn, so a loss shows where it happened: the start, the end or one turn.
 */
export function coverage(scriptTurns, transcriptText) {
  const said = words(transcriptText);
  const script = [];
  scriptTurns.forEach((turn, index) => words(turn).forEach((word) => script.push({ word, turn: index })));
  const rows = script.length + 1;
  const cols = said.length + 1;
  const table = new Uint16Array(rows * cols);
  for (let i = script.length - 1; i >= 0; i--) {
    for (let j = said.length - 1; j >= 0; j--) {
      table[i * cols + j] = script[i].word === said[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const matched = new Array(script.length).fill(false);
  for (let i = 0, j = 0; i < script.length && j < said.length;) {
    if (script[i].word === said[j]) { matched[i] = true; i++; j++; }
    else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) i++;
    else j++;
  }
  const perTurn = scriptTurns.map((_, turn) => {
    const own = script.map((item, i) => [item, i]).filter(([item]) => item.turn === turn);
    return own.length ? Math.round((own.filter(([, i]) => matched[i]).length / own.length) * 100) / 100 : 1;
  });
  const total = matched.filter(Boolean).length;
  return { overall: Math.round((total / script.length) * 1000) / 1000, perTurn, scriptWords: script.length, saidWords: said.length };
}

