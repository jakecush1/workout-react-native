# RepRise

A workout app for iPhone that also runs in a web browser at [ai-workout-web.onrender.com](https://ai-workout-web.onrender.com/). You make a training plan, log each workout set by set, and the app keeps you on track with a calendar, reminders, streaks and progress charts. An AI coach can design a plan for you and answer training questions.

## What it does

- **Plans, three ways:** answer a few questions and the AI coach designs one, copy one of 14 ready-made plans, or build your own from a library of 101 exercises.
- **Workout logging:** weight and reps, timed holds, or time and distance for cardio. Last time's numbers are filled in, and a rest timer runs between sets.
- **Calendar and reminders:** book workouts on dates, see which days were done or missed, and get reminded.
- **Progress:** charts, personal records, streaks and all-time totals.
- **AI coach chat:** it knows your profile, your plan and your recent workouts.

## What's in this folder

| | |
|---|---|
| `mobile/` | The app (React Native, Expo SDK 58, TypeScript) |
| `server/` | The API the app talks to (Node, Express, Prisma, PostgreSQL) |
| `update.sh` | Commits everything in this folder and pushes it to GitHub: `./update.sh "what changed"` |
| `api.sh`, `docker-compose.yml` | Shortcuts for running the API and its database on this computer |

## Run the app on an iPhone

You need [Node](https://nodejs.org) 20 or newer on the computer, the free **Expo Go** app on the phone, and a server for the app to talk to: a hosted one, or one on this computer (next section).

1. Create a free account at [expo.dev/signup](https://expo.dev/signup). Sign in with it in Expo Go (account icon, top right) and on the computer (`npx expo login`, once). Expo Go only opens a project when both use the same account.
2. Tell the app where the server is: create the file `mobile/.env` with the line `EXPO_PUBLIC_API_URL=https://your-server.onrender.com`. Without it the app looks for a server on this computer, port 4000.
3. Start the app, with the phone on the same Wi-Fi as the computer:

   ```bash
   cd mobile
   npm install        # first time only
   npx expo start
   ```

4. Scan the QR code with the iPhone camera. The app opens in Expo Go.

`npx expo start` only works from inside `mobile/`. Pressing `w` in that terminal opens the web version on the computer.

If Expo Go says the request timed out, the Wi-Fi is stopping the phone from reaching the computer. That is common on university and office networks. Connect the computer to the phone's hotspot and start the app again, or stay on the Wi-Fi and start it with `npx expo start --tunnel`.

## Run the server on your computer

This needs Docker, for the database.

```bash
cd server
npm install
npm run db:start          # PostgreSQL in Docker, on port 5433
cp -n .env.example .env   # skipped if you already have one; then set JWT_SECRET to a long random string
npm run setup             # creates the tables and loads the exercise library
npm run dev               # http://localhost:4000
```

Open `http://localhost:4000/health` to see that it is running. The server uses whichever database `server/.env` names, so keep the local address from `.env.example` there unless you mean to change live data.

## Put it online

Any Node host with a PostgreSQL database works. This project runs on a [Render](https://render.com) web service with a [Neon](https://neon.tech) database.

- Point the host at the `server` folder. Build with `npm install && npm run build && npm run setup` and start with `npm start`.
- Give it two settings: `DATABASE_URL` (the database's address) and `JWT_SECRET` (a long random string). Add AI keys to turn on the coach (below).
- Every push to `main` redeploys it. To check it, open `https://your-server.onrender.com/health`: it shows `"ok":true`, and `"ai":true` once an AI key is set. On Render's free plan the server sleeps when idle, so the first request can take a minute.

## Put the app on TestFlight

You need an Apple Developer account that Xcode is signed in to (Settings > Accounts), CocoaPods (`brew install cocoapods`) and Apple's free Transporter app.

```bash
cd mobile
scripts/testflight.sh
```

It builds the app against the server in `mobile/.env`, signs it and writes `mobile/build/RepRise.ipa`. Drag that file into Transporter and click **Deliver**. Apple takes each build number once, so the script raises `buildNumber` in `mobile/app.json` for the next build. For a new version, change `version` there. If only the signing fails (no internet, or Xcode is signed out), fix that and run `scripts/testflight.sh --sign-only`.

The bundle ID (`ca.jakecushway.reprise`) and the Apple team are in `mobile/app.json`. The privacy policy is `mobile/src/app/privacy.tsx`: the app shows it, and so does the web version at `/privacy`. The help page (`/support`) works the same way. The contact address on both is set in `mobile/src/lib/legal.ts`.

## The AI coach

- **Built in, free for everyone who uses your server.** Set one or more keys on the server: `GROQ_API_KEY` ([console.groq.com/keys](https://console.groq.com/keys)), `GEMINI_API_KEY` ([aistudio.google.com/apikey](https://aistudio.google.com/apikey)), `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY` (paid). They are tried in the order Claude, Groq, Gemini, OpenRouter: when one is busy or out of quota, the next one answers. Groq plus Gemini is a good free pair. Because everybody shares that free quota, each person gets 100 built-in AI requests a day and all people together 1,000.
- **A person's own AI account.** Under **Profile > AI coach** anyone can link their own key for Claude, OpenAI, Gemini, Groq or OpenRouter. The key stays on their device and is sent with each request; the server never stores it.
- **No AI at all.** Plans are then made by a rule-based generator, and the chat says the coach isn't available.

Every setting and its default is listed in `server/.env.example`. On Gemini's free tier Google may use what is sent to improve its products, and the coach sends the person's name, age, weight and plan.

## Web version

The live web version is at **[ai-workout-web.onrender.com](https://ai-workout-web.onrender.com/)**. Open it in any browser and sign in with the same account as on the phone.

The same app runs in a browser. Reminders don't work there, and a linked AI key is kept in the browser's storage.

```bash
cd mobile
EXPO_PUBLIC_API_URL=https://your-server.onrender.com npx expo export --platform web
```

This writes a plain website into `mobile/dist`. Any static host can serve it, as long as every address is sent to `/index.html`. On Render: **New > Static Site**, Root Directory `mobile`, Build Command `npm install && npx expo export --platform web`, Publish Directory `dist`, an environment variable `EXPO_PUBLIC_API_URL` holding your server address, and under **Redirects/Rewrites** a rule with source `/*`, destination `/index.html` and action Rewrite.

## Checks

```bash
cd server && npm run typecheck
cd mobile && npm run typecheck

# 251 AI checks against stand-in AI services. Refuses to run against any database but the local one:
cd server && DATABASE_URL="postgresql://workout:workout@localhost:5433/workout?schema=public" npm run test:ai

# 49 end-to-end checks against the API running on this computer. It creates and deletes a test
# account, so only run it while that API uses the local database:
cd server && npm run test:smoke
```

## Under the hood

- **Sign-in:** email and password. The app keeps a 90-day token in the iPhone Keychain.
- **Data:** PostgreSQL through Prisma; the tables are in `server/prisma/schema.prisma`. Weights are stored in kg and distances in km, and the app converts to each person's units.
- **AI permission:** the app asks before it first sends anything to an AI company (`mobile/src/lib/aiConsent.ts`). Apple requires this.
- **AI:** `server/src/lib/ai.ts` and `aiProviders.ts`. Every AI plan is checked against the exercise library, so the AI can't invent exercises. If the AI fails, the rule-based generator in `server/src/lib/generator.ts` makes the plan and the app says why.
