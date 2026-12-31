// What Node writes and Blood does not yet, taken out of Node's side of a comparison only. Blood stays
// compared as it is, so the lane that ports a behaviour turns its worlds red until it removes the entry here.
// Delete this file with its last entry.
const PENDING = [
  // Issue 3053, the repository's pull request template: the `pr` row's ownership and the listed body.
  [/,"owned":true,"legacyTitle":"(?:[^"\\]|\\.)*"(?:,"formShown":true)?/g, ''],
  [/(,isCrossRepository),body"/g, '$1"'],
  // Issue 3054, the open findings of a stopped lane in `crew show` and `crew finish`.
  [/^(?:Open|Readable open) findings.*\n(?:(?:  .*|Open outward items: .*|Outward review: .*|Unread (?:findings|records): .*)\n)*/gm, ''],
]

export const withoutPending = (text) => PENDING.reduce((out, [found, kept]) => out.replace(found, kept), text)
