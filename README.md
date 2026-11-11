# BakedBoston

**BakedBoston** is a full-stack food-rescue coordination platform that helps
move surplus bakery food to nearby food pantries through practical volunteer
delivery routes. It combines web and mobile workflows with an operations
research service that weighs food recovery, pantry coverage, distribution
equity, environmental impact, and volunteer convenience.

[Explore the platform](https://www.baked-boston.com) · [Try the simulator](https://www.baked-boston.com/simulator) · [Read the research paper](https://drive.google.com/file/d/1PWq5TEslgiLDK8kIR_Jxp0_W_wVE4uxC/view?usp=sharing) · [Optimizer repository](https://github.com/vapeyproductions/bakedboston-optimizer)

## Why BakedBoston

Food rescue is a coordination problem, not simply a distance-minimization
problem. A worthwhile route must respect bakery and pantry hours, preserve a
unique pickup for one driver, fit a volunteer's schedule and travel pattern,
and account for whether the receiving pantry can ultimately distribute the
food.

BakedBoston makes those trade-offs visible and operational. It supports the
people who make rescue possible—bakeries, pantries, volunteer drivers, and
administrators—while providing a transparent basis for route recommendations
and impact reporting.

## Product surfaces

| Surface | Purpose |
| --- | --- |
| **Public website** | Explains the project, displays a live one-driver route walkthrough, and links to research and methodology. |
| **Routing simulator** | Replays reproducible synthetic scenarios and compares BakedBoston with bounded adaptations of published food-rescue and volunteer-routing approaches. |
| **Mobile application** | Lets drivers browse and reserve routes, manage delivery progress, receive notifications, and submit operational updates. |
| **Partner and administrator workspaces** | Support organization onboarding, availability, pickup readiness, delivery confirmations, reporting, and operational review. |
| **Optimization service** | Builds and solves compatible driver–bakery–pantry assignments using Gurobi. |

## Routing and impact model

For each decision period, the optimizer creates a candidate route only when
the driver, bakery, and pantry satisfy operational requirements such as
availability windows, route duration, and geographic compatibility. It then
solves compatible assignments jointly, preventing a bakery pickup or driver
from being used more than once in the same batch.

Routes are ranked by an acceptance-adjusted expected-impact objective. The
objective balances:

- food ultimately distributed to recipients;
- service coverage and equitable distribution across pantries;
- pantry opportunity priority;
- net direct CO₂e benefit, including uncollected-food disposal, pantry residual
  disposal, and transportation; and
- volunteer practicality, including travel time, schedule fit, and spatial fit.

The acceptance estimate is a transparent logistic model used as a soft
criterion—not a hard relative cutoff—so a route with strong community benefit
can still be selected when its expected participation is lower than another
feasible option. The [research paper](https://drive.google.com/file/d/1PWq5TEslgiLDK8kIR_Jxp0_W_wVE4uxC/view?usp=sharing) documents the formulation,
assumptions, simulation design, and limitations in detail.

## Architecture

```mermaid
flowchart LR
  B[Bakeries] --> W[Next.js web platform]
  P[Pantries] --> W
  D[Volunteer drivers] --> M[Expo / React Native app]
  M --> W
  W --> DB[(Neon PostgreSQL)]
  W --> MAPS[Google Maps / Routes]
  W --> BLOB[Vercel Blob]
  W <--> O[Python + Gurobi optimizer]
  O --> DB
  O --> MAPS
```

The web platform stores operational state and exposes authenticated APIs. The
optimizer receives only the minimum operational network data required to build
routes, returns selected assignments and diagnostics, and never exposes its
credentials to browsers or the mobile app.

## Technology

- **Web:** Next.js 16, React 19, TypeScript, Tailwind CSS, Leaflet
- **Mobile:** React Native, Expo, TypeScript, Expo Location, Notifications,
  SecureStore, and Image Picker
- **Data:** Neon serverless PostgreSQL, Drizzle ORM, Drizzle Kit
- **Optimization:** Python, Gurobi, mixed-integer programming, rolling-horizon
  re-optimization, and seeded simulation
- **Infrastructure:** Vercel, Vercel Blob, Google Routes and Places APIs
- **Integrations:** Resend, Svix webhook verification, and Stripe Identity

## Reliability and data protection

- Role- and ownership-aware API access for drivers, partner organizations, and
  administrators.
- Passwords stored with scrypt-derived hashes; mobile session tokens are stored
  through Expo SecureStore.
- Delivery actions follow explicit state transitions and generate auditable
  operational records.
- Input validation and constrained upload types for user-provided data.
- The optimizer's private network feed excludes account credentials, private
  contacts, and unnecessary personal data.

See the [security and data integrity assessment](docs/BakedBoston%20Security%20and%20Data%20Integrity%20Assessment.docx) for the project-specific overview.

## Repository layout

```text
app/        Next.js pages, API routes, and operational workflows
mobile/     Expo / React Native application
db/         Drizzle database client and schema
drizzle/    Database migrations
docs/       Architecture, operations, and integration documentation
lib/        Shared application utilities
scripts/    Explicit maintenance and migration scripts
worker/     Supporting worker configuration
```

## Local development

### Web application

**Prerequisite:** Node.js `>=22.13.0`

```bash
npm install
npm run dev
```

The web application runs at `http://localhost:3000` by default.

Before exercising database-backed functionality, configure a private
`DATABASE_URL` for a Neon PostgreSQL database. Production optimizer settings
and the private API key are described in
[`docs/optimizer-integration.md`](docs/optimizer-integration.md). Never commit
credentials or environment files.

### Mobile application

```bash
cd mobile
npm install
npm run ios
# or
npm run android
```

Store distribution requires the relevant Expo account and Apple or Google
developer credentials. Build profiles are defined in `mobile/eas.json`.

## Quality checks

```bash
npm run lint
npm run build
npm run db:generate
npm run db:migrate
```

The routing simulator uses fixed seeds so scenarios and comparison conditions
can be reproduced. Institution assumptions and disposal allocations used by
the simulator are documented in the
[optimizer repository](https://github.com/vapeyproductions/bakedboston-optimizer/blob/main/docs/institutions.md).

## Additional documentation

- [Optimization-service integration](docs/optimizer-integration.md)
- [Account and approval model](docs/account-and-approval-model.md)
- [Notification and matching flow](docs/notification-and-matching.md)
- [Problem statement and solution overview](docs/BakedBoston%20Problem%20Statement%20and%20Solution%20Overview.docx)
- [BakedBoston research paper](https://drive.google.com/file/d/1PWq5TEslgiLDK8kIR_Jxp0_W_wVE4uxC/view?usp=sharing)
