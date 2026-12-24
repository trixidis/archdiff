---
title: Port Rust
author: Adrien
date: 2026-12-24
branch: rust-port
cost: { minutes: 1, tokens: 1248 }
id: l-4f0e308e
scope: repo
status: active
src: agent
---

core/ porte src/ et bin/ en Rust. La version Node reste la référence : vérifier tout changement d'analyse avec scripts/compare.py sur de vrais dépôts, sinon core/src/triage.rs peut déclarer mécanique un fichier à lire. fancy-regex dans core/src/triage.rs refuse (?-u:\b) : écrire des look-arounds ASCII. L'outil vise une appli de bureau, pas la CI : src-tauri/src/main.rs affiche les routes de core/src/server.rs par un protocole maison, sans port local. Rust vient de Homebrew (1.94.1, sans rustup) : Cargo.lock retient cargo-platform 0.3.3 car 0.3.5 exige rustc 1.97 ; mettre à jour avec CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo update.
