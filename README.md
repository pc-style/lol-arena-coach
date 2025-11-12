# LoL Arena Coach - Electron Overlay

Electron app który nakłada się na League of Legends i pokazuje sugestie coacha w czasie rzeczywistym.

## Setup

1. Zainstaluj zależności:
```bash
npm install
```

2. Ustaw OpenAI API key (opcjonalne, dla sugestii):
```bash
# Windows PowerShell
$env:OPENAI_API_KEY="your-api-key-here"

# Windows CMD
set OPENAI_API_KEY=your-api-key-here

# Linux/Mac
export OPENAI_API_KEY="your-api-key-here"
```

3. Uruchom aplikację:
```bash
npm start
```

## Jak to działa

- `main.js` - Electron main process, tworzy transparentne okno overlay
- `coach.js` - Polluje LoL Live Client API i generuje sugestie
- `overlay.html` - UI overlay który wyświetla sugestie
- `preload.js` - Bridge między overlay a Electron APIs

## Features

- ✅ Transparentne okno overlay (klikanie przechodzi przez)
- ✅ Zawsze na wierzchu (always-on-top)
- ✅ Ukryte z taskbara
- ✅ Pełnoekranowe pokrycie
- ✅ Automatyczne uruchamianie coach.js jako child process
- ✅ Bezpieczny IPC do czytania logów

## Dev mode

Dla debugowania z devtools:
```bash
npm run dev
```

## Uwagi

- Overlay jest click-through - nie będzie przeszkadzać w grze
- Coach.js musi mieć dostęp do LoL Live Client API (https://127.0.0.1:2999)
- Logi są zapisywane w `app.getPath("userData")/coach.log`

