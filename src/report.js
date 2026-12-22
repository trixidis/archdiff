// Markdown report of an architecture diff, for a pull-request comment or a CI job summary.
'use strict';

const MARKER = '<!-- archdiff-report -->';
const esc = s => String(s).replace(/\|/g, '\\|').replace(/</g, '&lt;');
const mid = id => 'n_' + id.replace(/[^A-Za-z0-9_]/g, '_');
const STATUS_FR = { added: 'nouveau', removed: 'supprimé', changed: 'modifié' };
const MEM_FR = { added: 'ajouté', removed: 'supprimé', signature: 'signature', body: 'code modifié' };

/** Mermaid flowchart of what moved: changed modules, new/removed dependencies, violations. */
function mermaid(d) {
  const viol = new Set(d.violations.map(v => v.edge));
  const edges = Object.values(d.edges).filter(e => e.status !== 'unchanged' || viol.has(e.id));
  const ids = new Set();
  for (const n of Object.values(d.nodes)) if (n.status !== 'unchanged') ids.add(n.id);
  for (const e of edges) { ids.add(e.from); ids.add(e.to); }
  if (!ids.size) return '';
  if (ids.size > 45) return `_Schéma omis : ${ids.size} modules touchés, ouvre la page interactive._\n`;
  const byLayer = {};
  for (const id of ids) (byLayer[d.nodes[id].layer] ||= []).push(d.nodes[id]);
  let m = '```mermaid\nflowchart TB\n';
  for (const [layer, ns] of Object.entries(byLayer)) {
    m += `  subgraph ${mid('L_' + layer)}["${layer}"]\n`;
    for (const n of ns) {
      const c = n.review && n.review.counts;
      const counts = c && (c.added || c.modified || c.removed) ? `<br/><small>+${c.added} ~${c.modified} −${c.removed}</small>` : '';
      const api = n.api ? (n.api.breaking ? '<br/><b>API ⚠</b>' : '<br/>API +') : '';
      m += `    ${mid(n.id)}["${n.id}${counts}${api}"]:::${n.status}\n`;
    }
    m += '  end\n';
    m += `  style ${mid('L_' + layer)} fill:#fbfaf7,stroke:#c9c4b8,color:#5d5a53\n`;
  }
  const styles = [];
  edges.forEach((e, i) => {
    const isViol = viol.has(e.id);
    m += `  ${mid(e.from)} ${e.status === 'removed' ? '-.->' : isViol ? '==>' : '-->'}${isViol ? '|"⚠"|' : ''} ${mid(e.to)}\n`;
    if (isViol) styles.push(`  linkStyle ${i} stroke:#d1361f,stroke-width:3px`);
    else if (e.status === 'added') styles.push(`  linkStyle ${i} stroke:#1f8a4c,stroke-width:2px`);
    else if (e.status === 'removed') styles.push(`  linkStyle ${i} stroke:#c2392b`);
  });
  m += styles.join('\n') + (styles.length ? '\n' : '');
  m += '  classDef added fill:#e3f4ea,stroke:#1f8a4c,color:#1d1c1a\n';
  m += '  classDef removed fill:#fbe6e3,stroke:#c2392b,stroke-dasharray:5 4,color:#1d1c1a\n';
  m += '  classDef changed fill:#fdf1dc,stroke:#b7791f,color:#1d1c1a\n';
  m += '  classDef unchanged fill:#f4f3ef,stroke:#b9b4a8,color:#1d1c1a\n';
  m += '```\n';
  return m;
}

function reportMarkdown(d, { link } = {}) {
  const s = d.stats;
  const newV = d.violations.filter(v => v.new);
  const oldV = d.violations.filter(v => !v.new);
  const changedMods = Object.values(d.nodes).filter(n => n.review && n.review.files.length);
  const linesA = changedMods.reduce((a, n) => a + n.review.files.reduce((x, f) => x + (f.added || 0), 0), 0);
  const linesR = changedMods.reduce((a, n) => a + n.review.files.reduce((x, f) => x + (f.removed || 0), 0), 0);

  let md = `${MARKER}\n## Architecture de la PR\n\n`;
  md += `\`${d.fromInfo.label}\` → \`${d.toInfo.label}\` · ${d.mode === "gradle" ? "modules Gradle" : "racine \`" + d.root + "\`"}\n\n`;
  const verdict = newV.length ? `**${newV.length} nouvelle${newV.length > 1 ? 's' : ''} violation${newV.length > 1 ? 's' : ''} des règles d'architecture**`
    : s.edgesAdded || s.edgesRemoved || s.nodesAdded || s.nodesRemoved ? "Pas de nouvelle violation, mais l'architecture bouge"
    : "Pas de changement d'architecture";
  md += `${newV.length ? '🔴' : s.edgesAdded || s.nodesAdded ? '🟡' : '🟢'} ${verdict}\n\n`;
  md += `| Modules | Dépendances | Code |\n|---|---|---|\n`;
  md += `| +${s.nodesAdded} −${s.nodesRemoved} ~${s.nodesChanged} | +${s.edgesAdded} −${s.edgesRemoved} | ${changedMods.length} module${changedMods.length > 1 ? 's' : ''}, +${linesA} −${linesR} lignes |\n\n`;
  if (link) md += `👉 **[Ouvrir la vue interactive](${link})** (diagramme, revue par classe, diff)\n\n`;

  if (d.rulesChange === 'modified' || d.rulesChange === 'removed') md += "**Cette PR modifie les règles d'archdiff** (`.archdiff/rules.json`). Celles de la base ont été appliquées.\n\n";
  if (d.triage) md += triageMarkdown(d) + '\n';

  if (newV.length) {
    md += `### Nouvelles violations\n\n| Dépendance | Règle | Pourquoi | Vient de |\n|---|---|---|---|\n`;
    for (const v of newV) {
      const e = d.edges[v.edge];
      const files = e ? [...new Set(e.refs.map(r => r.file.split('/').pop()))].slice(0, 3).map(f => `\`${f}\``).join(', ') : '';
      md += `| \`${esc(v.edge.replace('->', ' → '))}\` | ${esc(v.rule)} | ${esc(v.why || '')} | ${files} |\n`;
    }
    md += '\n';
  }

  const apiMods = Object.values(d.nodes).filter(n => n.api && !n.api.leaf).sort((x, y) => y.api.breaking - x.api.breaking || y.api.transitive.length - x.api.transitive.length);
  if (apiMods.length) {
    md += `### API publique\n\n| Module | Changement | Utilisé par | Importent ce qui change |\n|---|---|---|---|\n`;
    for (const n of apiMods) {
      const a = n.api, users = Object.keys(a.users);
      md += `| \`${n.id}\` | ${a.breaking ? `🔴 ${a.breaking} cassant${a.breaking > 1 ? 's' : ''}` : ''}${a.breaking && a.additive ? ', ' : ''}${a.additive ? `🟢 ${a.additive} ajout${a.additive > 1 ? 's' : ''}` : ''} | ${a.dependents.length} module${a.dependents.length > 1 ? 's' : ''}${a.transitive.length > a.dependents.length ? ` (${a.transitive.length} en indirect)` : ''} | ${users.length ? users.slice(0, 6).map(u => `\`${u}\``).join(', ') + (users.length > 6 ? ` et ${users.length - 6} autres` : '') : '—'} |\n`;
    }
    md += '\n';
    for (const n of apiMods.filter(x => x.api.breaking)) {
      md += `<details><summary>Changements cassants de <code>${n.id}</code></summary>\n\n\`\`\`diff\n`;
      for (const i of n.review.api.filter(x => x.breaking)) {
        if (i.signatureBefore) md += `- ${i.signatureBefore}\n`;
        if (i.signature) md += `+ ${i.signature}\n`;
      }
      md += '\`\`\`\n\n</details>\n\n';
    }
  }

  const diagram = mermaid(d);
  if (diagram) md += `### Ce qui bouge\n\n${diagram}\n`;

  const addedE = Object.values(d.edges).filter(e => e.status === 'added');
  const removedE = Object.values(d.edges).filter(e => e.status === 'removed');
  if (addedE.length || removedE.length) {
    md += `<details><summary>Dépendances : +${addedE.length} −${removedE.length}</summary>\n\n`;
    for (const e of addedE) md += `- ➕ \`${e.from} → ${e.to}\` (${[...new Set(e.refs.map(r => r.file.split('/').pop()))].slice(0, 3).join(', ')})\n`;
    for (const e of removedE) md += `- ➖ \`${e.from} → ${e.to}\`\n`;
    md += '\n</details>\n\n';
  }

  if (changedMods.length) {
    md += `### Revue par module\n\n| Module | Statut | Membres | Lignes |\n|---|---|---|---|\n`;
    for (const n of changedMods) {
      const c = n.review.counts;
      const la = n.review.files.reduce((x, f) => x + (f.added || 0), 0), lr = n.review.files.reduce((x, f) => x + (f.removed || 0), 0);
      md += `| \`${n.id}\` | ${STATUS_FR[n.status] || n.status} | +${c.added} ~${c.modified} −${c.removed} | +${la} −${lr} |\n`;
    }
    md += '\n';
    for (const n of changedMods) {
      if (!n.review.classes.length) continue;
      md += `<details><summary><code>${n.id}</code></summary>\n\n`;
      for (const cls of n.review.classes) {
        const name = cls.kind === 'file' ? cls.file.split('/').pop() : cls.name;
        md += `**${cls.kind === 'file' ? 'Fichier' : cls.kind} \`${name}\`**${cls.status !== 'changed' ? ` (${STATUS_FR[cls.status]})` : ''}\n\n`;
        if (cls.signatureBefore) md += '```diff\n- ' + cls.signatureBefore + '\n+ ' + cls.signature + '\n```\n';
        for (const m of cls.members.filter(x => x.status !== 'unchanged')) {
          md += `- ${MEM_FR[m.status]} : \`${m.signature}\``;
          if (m.signatureBefore) md += ` (avant : \`${m.signatureBefore}\`)`;
          md += '\n';
        }
        md += '\n';
      }
      md += '</details>\n\n';
    }
  }
  if (oldV.length) md += `<sub>${oldV.length} violation${oldV.length > 1 ? 's' : ''} déjà présente${oldV.length > 1 ? 's' : ''} avant cette PR (cycles compris).</sub>\n\n`;
  md += '<sub>Généré par [archdiff](https://github.com/trixidis/archdiff).</sub>\n';
  return md;
}

// ---------- triage ----------
const TITLES = { read: 'À lire', skim: 'À survoler', mechanical: 'Mécanique' };
const plain = s => s.replace(/`/g, '');
const lineCount = f => (f.binary ? 'binaire' : `+${f.added} −${f.removed}`);

function headline(t) {
  const s = t.summary;
  if (!s.total.files) return 'Aucun fichier modifié.';
  const pct = s.total.lines ? Math.round(100 * s.read.lines / s.total.lines) : 0;
  return `${s.read.lines} lignes à lire sur ${s.total.lines} (${pct} %)`;
}

/** Mechanical files, grouped by what proves them harmless. */
function mechanicalGroups(files) {
  const m = new Map();
  for (const f of files) { if (!m.has(f.group)) m.set(f.group, []); m.get(f.group).push(f); }
  return [...m];
}

function triageText(d) {
  const t = d.triage, by = l => t.files.filter(f => f.level === l);
  let out = `${d.repoName}  ${d.fromInfo.label} → ${d.toInfo.label}\n${headline(t)}\n`;
  for (const l of ['read', 'skim']) {
    const fs = by(l);
    if (!fs.length) continue;
    out += `\n${TITLES[l].toUpperCase()} (${fs.length})\n`;
    for (const f of fs) {
      out += `  ${f.path}  ${lineCount(f)}\n`;
      for (const r of f.reasons) out += `      ${r.level === 'strong' ? '!' : '·'} ${plain(r.text)}\n`;
    }
  }
  const mech = by('mechanical');
  if (mech.length) {
    out += `\nMÉCANIQUE (${mech.length})\n`;
    for (const [g, fs] of mechanicalGroups(mech)) out += `  ${plain(g)} : ${fs.length}\n`;
  }
  return out;
}

const cell = s => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function triageMarkdown(d) {
  const t = d.triage, s = t.summary, by = l => t.files.filter(f => f.level === l);
  let md = `### ${s.read.files} à lire · ${s.skim.files} à survoler · ${s.mechanical.files} mécaniques\n\n${headline(t)}\n`;
  const table = fs => `\n| Fichier | Lignes | Pourquoi |\n|---|---|---|\n${fs.map(f => `| \`${cell(f.path)}\` | ${lineCount(f)} | ${f.reasons.map(r => cell(r.text)).join('<br>')} |`).join('\n')}\n`;
  if (s.read.files) md += table(by('read'));
  if (s.skim.files) md += `\n<details><summary>À survoler (${s.skim.files})</summary>\n${table(by('skim'))}\n</details>\n`;
  if (s.mechanical.files) md += `\n<details><summary>Mécanique (${s.mechanical.files})</summary>\n\n${mechanicalGroups(by('mechanical')).map(([g, fs]) => `- ${g} (${fs.length})\n${fs.map(f => `  - \`${f.path}\``).join('\n')}`).join('\n')}\n\n</details>\n`;
  return md;
}

module.exports = { triageText, triageMarkdown, reportMarkdown, mermaid, MARKER };
