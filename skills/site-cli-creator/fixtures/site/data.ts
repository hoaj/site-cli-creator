// Fake data and the GraphQL schema of the fixture "shop account" site.
// Every name, number and id here is invented.

import { GraphQLFailure, type Schema } from "./graphql";

export type Subscription = {
  id: string;
  name: string;
  status: "active" | "terminated" | "pending";
  startDate: string | null;
  price: number | null;
  currency: string;
  features: { code: string; label: string }[];
};

export type Invoice = {
  id: string;
  number: string;
  issuedAt: string;
  dueDate: string | null;
  amountDKK: number;
  status: "paid" | "open";
  pdfUrl: string | null;
  lines: { text: string; amountDKK: number; period: { from: string; to: string } | null }[];
};

export type Note = { id: string; text: string; createdAt: string };

/** A service notice ("driftsmeddelelse"): served only as a server-rendered page, /notices (#102). */
/** `streets`: one per line on the page, separated only by `<br>` (#124). */
export type Notice = { id: string; title: string; area: string; streets: string[]; startsAt: string | null; startsText: string };

/** An event on the public calendar page, /calendar: only in an inline script's `let calendarEvents = [...]`, as a CMS plugin writes it (#112). */
export type CalendarEvent = { title: string; start: string; end: string; permalink: string };

/** The one test user. `username`/`password` are what /login accepts. */
export const USER = {
  username: "test",
  password: "test",
  accountRef: "acc_7f3a91",
  personRef: "per_19c2e4",
  customerId: "C-48213307",
  cpr: "0101901234",
  email: "test.testesen@example.dk",
};

export const ACCOUNT = {
  id: "A-55102",
  customerId: USER.customerId,
  name: "Test Testesen",
  email: USER.email as string | null,
  phone: null as string | null,
  createdAt: "2019-04-02T09:15:00Z",
};

export const SUBSCRIPTIONS: Subscription[] = [
  {
    id: "S-1001",
    name: "Bredbånd 1000/1000",
    status: "active",
    startDate: "2024-03-01",
    price: 399,
    currency: "DKK",
    features: [
      { code: "wifi6", label: "WiFi 6 router" },
      { code: "static-ip", label: "Fast IP-adresse" },
    ],
  },
  { id: "S-1002", name: "TV Mellempakke", status: "active", startDate: "2023-11-15", price: 329.5, currency: "DKK", features: [] },
  { id: "S-1003", name: "Streaming-tillæg", status: "active", startDate: null, price: null, currency: "DKK", features: [] },
  {
    id: "S-0904",
    name: "Mobil 20 GB",
    status: "terminated",
    startDate: "2021-06-01",
    price: 129,
    currency: "DKK",
    features: [{ code: "eu-roaming", label: "Roaming i EU" }],
  },
];

export const INVOICES: Invoice[] = [
  {
    id: "INV-2024-0311",
    number: "88120311",
    issuedAt: "2024-10-01",
    dueDate: "2024-10-15",
    amountDKK: 728.5,
    status: "open",
    pdfUrl: null,
    lines: [
      { text: "Bredbånd 1000/1000", amountDKK: 399, period: { from: "2024-10-01", to: "2024-10-31" } },
      { text: "TV Mellempakke", amountDKK: 329.5, period: { from: "2024-10-01", to: "2024-10-31" } },
    ],
  },
  {
    id: "INV-2024-0287",
    number: "88110287",
    issuedAt: "2024-09-01",
    dueDate: null,
    amountDKK: 857.5,
    status: "paid",
    pdfUrl: "/api/invoices/INV-2024-0287/pdf",
    lines: [
      { text: "Bredbånd 1000/1000", amountDKK: 399, period: { from: "2024-09-01", to: "2024-09-30" } },
      { text: "TV Mellempakke", amountDKK: 329.5, period: { from: "2024-09-01", to: "2024-09-30" } },
      { text: "Gebyr for papirfaktura", amountDKK: 129, period: null },
    ],
  },
];

export const NOTICES: Notice[] = [
  { id: "N-4471", title: "Planlagt vedligehold af fibernettet", area: "Aarhus C", streets: ["Vestergade 1-29", "Klostergade"], startsAt: "2026-12-03T22:00", startsText: "3. december kl. 22" },
  { id: "N-4480", title: "Ustabilt TV-signal", area: "Odense SØ", streets: ["Hjallesevej"], startsAt: null, startsText: "Nu" },
  { id: "N-4502", title: "Opgradering af mobilmaster", area: "Aarhus C", streets: ["Åboulevarden", "Mejlgade 2-48", "Skolegade"], startsAt: "2026-12-09T01:30", startsText: "9. december kl. 1.30" },
];

/** An event the hosted search API on the second host name finds (#103). */
export type Listing = { id: string; title: string; venue: string; startsAt: string };

export const EVENTS: Listing[] = [
  { id: "E-101", title: "Koncert i Musikhuset", venue: "Musikhuset Aarhus", startsAt: "2026-12-12T20:00" },
  { id: "E-102", title: "Julemarked på havnen", venue: "Aarhus Ø", startsAt: "2026-12-13T11:00" },
  { id: "E-103", title: "Stand-up aften", venue: "Train", startsAt: "2026-12-18T19:30" },
];

/** The search key the events page's script builds at runtime, so it is in no text the site serves (#103). */
export const SEARCH_KEY = "fx-search-42";

// One title holds a `]`, one a `"`: the literal is read string-aware, not cut at the first bracket.
export const CALENDAR_EVENTS: CalendarEvent[] = [
  { title: "Julekoncert [udsolgt]", start: "2026-12-12T19:30", end: "2026-12-12T21:30", permalink: "/kalender/julekoncert" },
  { title: 'Foredrag: "Byens huse"', start: "2026-12-15T17:00", end: "2026-12-15T18:30", permalink: "/kalender/foredrag-byens-huse" },
  { title: "Nytårsløb", start: "2026-12-31T11:00", end: "2026-12-31T13:00", permalink: "/kalender/nytaarsloeb" },
];

/** The Next.js-style area (server.ts --next, #251): a place's page lists the events of its groups, a group's page its own. */
export type Place = { slug: string; city: string; country: string };
export type Group = { urlname: string; name: string; place: string; members: number };
export type GroupEvent = { id: string; group: string; title: string; startsAt: string; venue: string | null; going: number };

// A place slug has two parts (<country>--<city>) and a group's urlname is one word, so neither looks like an id or a slug.
export const PLACES: Place[] = [
  { slug: "dk--aarhus", city: "Aarhus", country: "dk" },
  { slug: "dk--odense", city: "Odense", country: "dk" },
];

export const GROUPS: Group[] = [
  { urlname: "strikkecafe", name: "Strikkecafé Aarhus", place: "dk--aarhus", members: 214 },
  { urlname: "loebeklubben", name: "Løbeklubben ved Åen", place: "dk--aarhus", members: 96 },
  { urlname: "braetspil", name: "Brætspil i Odense", place: "dk--odense", members: 87 },
];

export const GROUP_EVENTS: GroupEvent[] = [
  { id: "301845527", group: "strikkecafe", title: "Strik og kaffe", startsAt: "2026-12-14T19:00", venue: "Dokk1", going: 12 },
  { id: "301845530", group: "strikkecafe", title: "Juleworkshop", startsAt: "2026-12-21T14:00", venue: null, going: 8 },
  { id: "301871102", group: "loebeklubben", title: "Juleløb langs åen", startsAt: "2026-12-20T10:00", venue: "Mølleparken", going: 31 },
  { id: "301902114", group: "braetspil", title: "Brætspilsaften", startsAt: "2026-12-16T18:30", venue: "Spilcaféen", going: 20 },
];

/** The Next.js build id in the area's data paths (`/_next/data/<build>/...`); another one answers 404, as after a deploy. */
export const NEXT_BUILD_ID = "q7Rk2LmX9pT4vWb8";

export type Store = { notes: Note[] };

export function newStore(): Store {
  return { notes: [{ id: "N-1", text: "Kunden ønsker opkald efter kl. 16", createdAt: "2024-08-20T12:00:00Z" }] };
}

/** What a resolver knows about the caller: the logged-in customer, or none for `auth: "none"`. */
export type GraphQLContext = { store: Store; customerId: string | null };

/**
 * Builds the schema. `withoutPrice` models the "graphql-validation" drift (the field was
 * removed); `noteArg` is the name addNote takes the note under ("body" in the "write-shape" drift).
 */
export function buildSchema(opts: { withoutPrice: boolean; noteArg: "text" | "body" }): Schema<GraphQLContext> {
  const subscription: Schema<GraphQLContext>["types"][string] = {
    id: { type: "ID" },
    name: { type: "String" },
    status: { type: "String" },
    startDate: { type: "String" },
    price: { type: "Float" },
    currency: { type: "String" },
    features: { type: "Feature" },
  };
  if (opts.withoutPrice) delete subscription.price;

  const requireAccount = (accountId: unknown) => {
    if (accountId !== ACCOUNT.id) throw new GraphQLFailure("Account not found.", "NOT_FOUND");
  };

  return {
    query: "Query",
    mutation: "Mutation",
    types: {
      Query: {
        getAccount: {
          type: "Account",
          args: { customerId: "ID" },
          resolve: (_p, args, ctx) => {
            // Logged-in callers must name their own customer; the public mode serves the demo account.
            if (ctx.customerId !== null && args.customerId !== ctx.customerId)
              throw new GraphQLFailure("Customer does not belong to this session.", "FORBIDDEN");
            return ACCOUNT;
          },
        },
        listSubscriptions: {
          type: "Subscription",
          args: { accountId: "ID!" },
          resolve: (_p, args) => {
            requireAccount(args.accountId);
            return SUBSCRIPTIONS;
          },
        },
      },
      Mutation: {
        addNote: {
          type: "Note",
          args: { accountId: "ID!", [opts.noteArg]: "String!" },
          resolve: (_p, args, ctx) => {
            requireAccount(args.accountId);
            const raw = args[opts.noteArg];
            const text = typeof raw === "string" ? raw.trim() : "";
            if (!text || text.length > 500) throw new GraphQLFailure("Note text must be 1-500 characters.", "BAD_USER_INPUT");
            const note = { id: `N-${ctx.store.notes.length + 1}`, text, createdAt: new Date().toISOString() };
            ctx.store.notes.push(note);
            return note;
          },
        },
      },
      Account: {
        id: { type: "ID" },
        customerId: { type: "ID" },
        name: { type: "String" },
        email: { type: "String" },
        phone: { type: "String" },
        createdAt: { type: "String" },
        notes: { type: "Note", resolve: (_p, _a, ctx) => ctx.store.notes },
      },
      Subscription: subscription,
      Feature: { code: { type: "String" }, label: { type: "String" } },
      Note: { id: { type: "ID" }, text: { type: "String" }, createdAt: { type: "String" } },
    },
  };
}
