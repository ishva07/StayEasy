![CI](https://github.com/ishva07/StayEasy/actions/workflows/ci.yml/badge.svg)

# StayEasy

**A production-style hotel booking platform that never double-books a room, even when many guests pay at the same moment.**

[**Live site**](https://stayeasy.duckdns.org) · [**Demo video**](https://youtu.be/ZCuwEBqWLbQ) · [**Source**](https://github.com/ishva07/StayEasy)

`Node.js` `TypeScript` `Next.js` `Express` `PostgreSQL` `Prisma` `Redis` `Docker` `GitHub Actions` `Azure`

<!-- Add 2-3 screenshots here, for example:
![Home page](docs/screenshots/home.png)
![Admin dashboard](docs/screenshots/admin.png)
-->

## Why this project is interesting

Most booking demos stop at CRUD. StayEasy focuses on the parts that break in real systems:

| Problem | How StayEasy handles it |
|---|---|
| Two guests pay for the same room at the same time | Redis room-hold lock (per room, per night) plus a PostgreSQL row lock (`SELECT ... FOR UPDATE`) at confirmation |
| Razorpay sends the same webhook twice | Signature check on the raw body plus a unique event-ID constraint, so each event is processed once |
| A payment arrives for a room that is no longer free, or with the wrong amount | The payment is recorded and refunded automatically |
| The AI search service fails | A rule-based parser takes over, so search keeps working |
| A bad deploy | Tests gate every deploy, and every image is tagged by commit for rollback |

## Features

**Guests**
- Register, log in, refresh-token rotation
- Search and filter hotels by city, type, amenities, capacity, price, rating and availability
- Natural-language search ("hotel under 3000 in Goa")
- 10-minute room hold during checkout, online payment, booking history, cancellation with refund tracking
- Reviews and ratings

**Admins**
- Manage hotels, rooms, cities, property types, amenities and image galleries
- Manage bookings, review moderation, users, roles and permissions (RBAC)
- Analytics dashboard for revenue and booking trends, plus AI search logs

## Architecture

```mermaid
flowchart LR
  U[Browser] --> N[Nginx - HTTPS]
  N --> F[Next.js frontend]
  N --> A[Express API /api/v1]
  F --> A
  A --> P[(PostgreSQL)]
  A --> R[(Redis: room holds, rate limits)]
  A --> G[Gemini: search parsing]
  A --> Z[Razorpay: payments]
  Z -- signed webhooks --> A
  A --> C[Cloudinary: images]
  A --> M[SMTP: email]
```

The API follows a route, controller, service structure organised by feature. Middleware order: rate limit, CORS, authentication, permissions, validation.

## Tech stack

- **Backend:** Node.js 22, Express 5, TypeScript, Prisma 6, PostgreSQL 16, Redis, Zod
- **Frontend:** Next.js 16, React 19, Tailwind CSS 4, TanStack Query and Table, Zustand
- **Integrations:** Razorpay, Cloudinary, Google Gemini, Nodemailer
- **Infrastructure:** Docker Compose, Nginx, Azure VM, GitHub Actions, Docker Hub
- **Testing:** Vitest, Supertest

## Engineering deep dives

**1. Double-booking prevention.** When checkout starts, the API sets one Redis key per night with `SET key value EX 600 NX`. `NX` makes the check-and-set atomic, so only one guest wins. If any night is taken, keys already acquired are rolled back. The check-out day is not held, so back-to-back stays work. At payment time, the webhook locks the room row in PostgreSQL and checks for overlapping bookings again.

**2. Payment reliability.** Webhooks are verified with HMAC-SHA256 over the raw request body. Event IDs are stored under a unique constraint, with a quick pre-check and a database-level backup. The capture handler compares the captured amount, the user and the hold ID against the saved checkout. Any mismatch, missing record or room conflict marks the payment as an orphan and issues a refund. If the refund call itself fails, the payment is flagged `FAILED` and the customer is told.

**3. AI search with a safety net.** Gemini only turns text into structured filters. It never touches the database. If it fails, a deterministic parser produces the filters, and the query runs against PostgreSQL full-text search.

**4. Auth and access control.** Short-lived access tokens, single-use refresh tokens stored in the database, permission-based RBAC enforced by shared middleware, and Redis-backed rate limits per route.

## Automated testing

**31 tests** run against **real PostgreSQL and Redis** (throwaway Docker containers), not mocks. External services (Razorpay refunds, email) are mocked, so tests are fast, free and deterministic.

| Area | What is tested |
|---|---|
| Room-hold lock | Hold and expiry, second guest rejected, partial-overlap rollback, back-to-back stays, **10 parallel requests produce exactly 1 winner** |
| Webhook security | Missing or tampered signature rejected, missing event ID, same event delivered twice processed once |
| `payment.captured` | Happy path creates a confirmed booking and releases the hold; refunds for amount, user, hold ID mismatch, unknown payment and booking conflict; repeat payment under a new event ID changes nothing; missing notes returns 422; refund API failure; **two simultaneous payments for one room give one booking and one refund** |
| Other events | `payment.failed` releases the hold; `refund.processed` and `refund.failed` update the payment (including ignoring a late failure after completion) |

Safety guards: the test setup refuses to run unless `DATABASE_URL` and `REDIS_PORT` point at the test containers, so real data can never be wiped.

### Run the tests

```bash
# from the repository root: start the test Postgres (5435) and Redis (6380)
docker compose -f docker-compose.test.yml up -d

cd backend
npm install
npm run db:test:migrate
npm test
```

## CI/CD pipeline

```mermaid
flowchart LR
  PR[Pull request] --> T[CI: tests + build]
  T -->|green| M[Merge to main]
  M --> CI2[CI on main]
  CI2 -->|green| B[Build backend + frontend images]
  B --> H[Push to Docker Hub]
  H --> D[SSH deploy to Azure VM]
  D --> MG[prisma migrate deploy]
  MG --> HC[Health check]
```

- **CI** (GitHub Actions): starts PostgreSQL and Redis, runs migrations, runs all tests, builds the backend.
- **Branch protection:** `main` only accepts pull requests whose tests pass.
- **CD:** runs only after CI succeeds on `main`. It builds both images, pushes them to Docker Hub as `latest` and as the commit SHA, deploys to the Azure VM over SSH, applies Prisma migrations and checks that the API answers.
- **Rollback:** every deploy keeps an immutable image tagged with its commit SHA. To roll back, pull an earlier SHA on the VM and recreate the containers, or revert the commit and let the pipeline redeploy.

## Getting started (local)

**Prerequisites:** Node.js 22, npm, Docker with Docker Compose. Cloudinary, Gemini, Razorpay and SMTP credentials are needed for those features.

```bash
# 1. Start PostgreSQL (5434) and Redis (6379)
docker compose up -d postgres redis

# 2. Backend
cd backend
npm install
copy .env.example .env      # use cp on macOS/Linux; set DATABASE_URL to localhost:5434
npx prisma migrate dev
npx prisma db seed
npm run dev

# 3. Frontend (second terminal)
cd frontend
npm install
copy .env.example .env.local
npm run dev
```

API: `http://localhost:5000` · Frontend: `http://localhost:3000`

## Environment variables

Copy the example files and never commit real secrets.

**Backend (`backend/.env`)**

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `PORT` | API port (default `5000`) |
| `JWT_SECRET`, `COOKIE_PARSER` | Token and cookie signing |
| `FRONTEND_URL` | Allowed frontend origin |
| `REDIS_HOST`, `REDIS_PORT` | Redis connection |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Image uploads |
| `GEMINI_API_KEY` | Natural-language search |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Payments and webhook verification |
| `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM` | Transactional email |

**Frontend (`frontend/.env.local`)**

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_API_URL` | API base URL, for example `http://localhost:5000/api/v1` |

## Key API endpoints

All routes start with `/api/v1`. Many need authentication and a matching permission.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/auth/register`, `/auth/login`, `/auth/refresh` | Account and session |
| `GET` | `/auth/me` | Current user |
| `GET` | `/hotels`, `/hotels/:hotelId/rooms` | Browse hotels and rooms |
| `POST` | `/search/ai` | Natural-language search |
| `POST` | `/bookings/initiate` | Start checkout, hold the room, create a payment order |
| `GET` | `/bookings/confirmation-status/:holdId` | Poll checkout result |
| `GET` | `/bookings/myBookings` | Current user's bookings |
| `PATCH` | `/bookings/:bookingId/cancel` | Cancel and refund |
| `POST` | `/payments/webhook` | Razorpay webhook (signature verified) |
| `GET` / `PATCH` / `PUT` | `/users`, `/users/:userId/role`, `/roles/:roleId/permissions` | Admin: users, roles, permissions |
