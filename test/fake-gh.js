#!/usr/bin/env node
// Stands in for the GitHub CLI: answers from the JSON file named by FAKE_GH, records its calls.
'use strict';
const fs = require('fs');
const args = process.argv.slice(2), data = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8'));
fs.appendFileSync(process.env.FAKE_GH + '.log', JSON.stringify(args) + '\n');
if (data.error) { process.stderr.write(data.error + '\n'); process.exit(1); }
if (args[0] === 'pr' && args[1] === 'view') process.stdout.write(JSON.stringify(data.view));
else if (args[0] === 'api' && args[1] === 'graphql') {
  const after = k => args.find(a => a.startsWith(k + '='))?.slice(k.length + 1);
  // Two threads per page, to exercise pagination.
  const page = (all, k, size) => { const s = Number(after(k) || 0); return { nodes: all.slice(s, s + size), pageInfo: { hasNextPage: s + size < all.length, endCursor: String(s + size) } }; };
  process.stdout.write(JSON.stringify({ data: { viewer: { login: 'moi' }, repository: { pullRequest: { reviewThreads: page(data.threads, 'threads', 2), comments: page(data.comments, 'comments', 100), reviews: page(data.reviews, 'reviews', 100) } } } }));
} else process.exit(3);
