## KX-Bridge 0.9.30-nightly15 — Nightly Build

[experimental] May be unstable — for testers and early adopters only.

### Changes since `nightly-0.9.30-nightly14`

- Feat: the power-switch toggle in the header now has an opt-in setting (Settings → Power Switch → "Aktuellen Status statt Aktion anzeigen") to show the printer's actual current on/off state instead of the available toggle action. Default behavior (showing the action) is unchanged; some users preferred the switch to mirror reality rather than show what a click would do.


---

### Update Docker image

```bash
docker compose pull && docker compose up -d
```

Image tag: `gitea.it-drui.de/viewit/kx-bridge:nightly`
