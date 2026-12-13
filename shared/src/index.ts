// Types shared between client and server, matching the API's actual JSON
// shapes (dates arrive as ISO strings, not Date objects). Domain rows mirror
// server/src/db/schema.ts field-for-field; nest/derived shapes match what
// each route actually returns.
//
// Node-graph model (docs/node-graph-model.md): tiles, tasks, lines and
// requirements are all nodes in one per-bingo DAG. "Task" and "line" are not
// kinds — a task is a node that happens to be a direct child of a tile's
// node; a line is a node referenced by a BingoLine row. NodeStatus is
// derived at read time, never stored (see TeamNodeState).

import type { ExclusivityRule } from "./exclusivity.ts";
import type { DiscordChannelTemplate } from "./discord.ts";
import type { AuditVisibility } from "./audit.ts";
import type { AchievementCount } from "./achievements.ts";
import type { PlayerTitleFacts, TitleSettings } from "./titles.ts";
import type { TimeZoneRegion } from "./timezone.ts";
import type { ProofCheck, SubmissionKind } from "./proof.ts";
import type { HistoricalRecorded } from "./historical.ts";
import type { PlayerAccess, RestrictionEntry } from "./permissions.ts";
import type { NotificationSocketMessage } from "./notifications.ts";

export type Stage = "planning" | "signup" | "captains" | "draft" | "reveal" | "live" | "complete";
export const STAGE_ORDER: Stage[] = ["planning", "signup", "captains", "draft", "reveal", "live", "complete"];

// Play has started: team names and player ratings lock on this (see the server's
// bingoService.isBoardLocked).
export function isBoardLocked(stage: Stage): boolean {
  return stage === "live" || stage === "complete";
}

// The board itself (tiles, tasks, points, lines) stays editable through the live stage, so a mistake
// can be fixed mid-event, and is locked once the bingo is complete (mirrors the server's
// bingoService.assertBoardEditable).
export function isBoardEditingLocked(stage: Stage): boolean {
  return stage === "complete";
}

export const STAGE_LABEL: Record<Stage, string> = {
  planning: "Planning",
  signup: "Signups open",
  captains: "Signups closed",
  draft: "Draft",
  reveal: "Board revealed",
  live: "Live",
  complete: "Finished",
};

/** What players are waiting for while in `stage`, and the scheduled time if a mod set one. */
export interface StageMilestone {
  label: string;
  at: string | null;
}

export function nextMilestone(bingo: Pick<Bingo, "stage" | "signupOpensAt" | "draftScheduledAt" | "revealScheduledAt" | "startsAt" | "endsAt">): StageMilestone | null {
  switch (bingo.stage) {
    case "planning":
      return { label: "Signups open", at: bingo.signupOpensAt };
    case "signup":
    case "captains":
      return { label: "Draft", at: bingo.draftScheduledAt };
    case "draft":
      return { label: "Board reveal", at: bingo.revealScheduledAt };
    case "reveal":
      return { label: "Bingo starts", at: bingo.startsAt };
    case "live":
      return { label: "Bingo ends", at: bingo.endsAt };
    case "complete":
      return null;
  }
}

export type NodeStatus = "not_started" | "in_progress" | "pending_approval" | "completed";
export type SubmissionStatus = "pending" | "approved" | "rejected";

export interface User {
  id: string;
  discordId: string;
  discordUsername: string;
  discordGlobalName: string | null;
  discordGuildNick: string | null;
  discordAvatar: string | null;
  /**
   * Their own picture in the clan's Discord server, as `<guild id>/<avatar hash>`; null when they haven't set one
   * there. Shown in place of discordAvatar (avatarUrl). Optional: a Wrapped published before it was stored lacks it.
   */
  discordGuildAvatar?: string | null;
  /**
   * The RSN this player signed up with in the bingo the response is about. The server sets it on the users it sends
   * inside a bingo (a roster, a submission, the stats, the audit log); it is absent on site-level lists, and for an
   * account with no signup in that bingo (a mod who isn't playing). See playerName.
   */
  rsn?: string | null;
  /** Was a member of the clan's Discord server at last login. */
  inGuild: boolean;
  isAdmin: boolean;
  /** MCP access (CONTEXT.md): the MCP server's curated tools over Finished Bingos, without being a site admin. */
  mcpAccess: boolean;
  /** When the account finished or skipped the Tutorial (CONTEXT.md); null until then. */
  tutorialSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Another person as a response shows them: enough for a name, an avatar and an RSN, never their account flags
 * (isAdmin, inGuild) or timestamps. Every response that lists someone other than the viewer uses this; only the
 * viewer's own record (/api/me) and site-admin user management send the full User.
 */
export type PublicUser = Pick<User, "id" | "discordId" | "discordUsername" | "discordGlobalName" | "discordGuildNick" | "discordAvatar" | "discordGuildAvatar"> & {
  rsn: string | null;
};

export const SIGNUP_MODES = ["solo", "duo"] as const;
export type SignupMode = (typeof SIGNUP_MODES)[number];

// Who makes the draft (bingos.cutMode), so the teams come out the same shape:
// - "even": every team drafts the same number of pairs and the same number of singles; the newest pairs and the
//   newest singles that don't split evenly across the teams are cut. (A solo bingo has only singles.)
// - "pairs_only" (duo bingos): every team drafts the same number of pairs; the newest pairs that don't split evenly,
//   and every single, are cut.
// - "none": everyone is drafted, in any order, and teams may come out uneven.
export const CUT_MODES = ["even", "pairs_only", "none"] as const;
export type CutMode = (typeof CUT_MODES)[number];

// The setting CutMode replaced, only still read from older export files: "cut" is now "even", "singles" is "none".
export type LeftoverMode = "cut" | "singles";

// Keep in sync with server/src/middleware/upload.ts (the server can't import this at runtime).
export const MAX_UPLOAD_MB = 5;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

export interface Bingo {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  theme: string;
  stage: Stage;
  boardRows: number;
  boardCols: number;
  signupMode: SignupMode;
  cutMode: CutMode;
  // Tell signups at risk of being cut, on their signup page.
  warnLeftovers: boolean;
  buyinAmount: number | null;
  bonusPotAmount: number;
  rulesMarkdown: string | null;
  /** Items a team may use in one place only (see exclusivity.ts). */
  exclusivityRules: ExclusivityRule[];
  signupOpensAt: string | null;
  draftScheduledAt: string | null;
  revealScheduledAt: string | null;
  startsAt: string | null;
  endsAt: string | null;
  // Wise Old Man integration settings (see server/src/services/womCompetitionService.ts).
  // womGroupVerificationCode is intentionally absent — the server never
  // serializes it into a response (bingoService.toPublicBingo); the admin
  // settings form treats it as a write-only field.
  womEnabled: boolean;
  womGroupId: string | null;
  womCompetitionId: number | null;
  womSyncError: string | null;
  // Discord team sync (server/src/services/discordTeamService.ts): a role and private channels per Team.
  discordEnabled: boolean;
  /** The name of the Discord category the sync makes; null: the Bingo's name. Unused with discordCategoryId. */
  discordCategoryName: string | null;
  /** An existing Discord category to put the Teams' channels in instead (never edited or deleted). Null: make one. */
  discordCategoryId: string | null;
  /** Dev servers only: a Discord server to try the sync on instead of the clan's. Null: the clan's. */
  discordGuildId: string | null;
  /** The channels every Team gets (Settings > Discord). See discord.ts. */
  discordChannels: DiscordChannelTemplate[];
  discordSyncError: string | null;
  discordSyncedAt: string | null;
  draftStarted: boolean;
  createdByUserId: string;
  createdAt: string;
  // Achievements master switch (CONTEXT.md "Achievement"): off hides every Achievement from reads, counts and
  // popups for this bingo, but earning keeps happening in the background (see achievementService.ts).
  achievementsEnabled: boolean;
  /** "Show screenshots once Finished": off, other teams' screenshots are left out for anyone but Moderators. */
  showScreenshotsWhenFinished: boolean;
  /** "Publish Wrapped when the Bingo finishes" (CONTEXT.md "Wrapped"): off by default. */
  publishWrappedOnFinish: boolean;
  /** "One Superlative per Player" (CONTEXT.md "Superlative"): a Player who tops several keeps one. Off by default. */
  superlativesOneEach: boolean;
  /**
   * The raids and bosses Wrapped's "Who killed it the most" part looks at (CONTEXT.md "Wrapped"): Wise Old Man boss
   * metrics, in display order. A new Bingo starts with the previous Bingo's list.
   */
  wrappedBosses: string[];
  /** Sealed Tiles (CONTEXT.md): during Board revealed, Players and Captains can't open Tiles. See areTilesSealed. */
  sealedTiles: boolean;
  /** During Board revealed, the rules text is held back from Players and Captains. See areRulesHidden. */
  hideRules: boolean;
  /** A Historical Bingo (CONTEXT.md): imported from another website, always Finished and read-only. See historical.ts. */
  historical: boolean;
}

/**
 * Sealed Tiles (CONTEXT.md) only ever apply during Board revealed, so they end by themselves at Live. Mirrors
 * bingoService.areTilesSealed on the server. Whether they're sealed for a given viewer also depends on the viewer
 * (Moderators and Admins can always open Tiles).
 */
export function areTilesSealed(bingo: Pick<Bingo, "stage" | "sealedTiles">): boolean {
  return bingo.sealedTiles && bingo.stage === "reveal";
}

/** Hide rules: during Board revealed only, like Sealed Tiles. Mirrors bingoService.areRulesHidden on the server. */
export function areRulesHidden(bingo: Pick<Bingo, "stage" | "hideRules">): boolean {
  return bingo.hideRules && bingo.stage === "reveal";
}

export interface TileCategory {
  id: string;
  bingoId: string;
  label: string;
  colorHex: string | null;
  sortOrder: number;
}

/** The longest a Team name can be: the most a Wise Old Man competition team name can be. */
export const TEAM_NAME_MAX = 30;

/** A Team name cut to TEAM_NAME_MAX, never splitting a character made of two UTF-16 units (WOM counts units). */
export function fitTeamName(name: string): string {
  let fitted = name.trim().slice(0, TEAM_NAME_MAX);
  if (/[\uD800-\uDBFF]$/.test(fitted)) fitted = fitted.slice(0, -1);
  return fitted.trimEnd();
}

export interface Team {
  id: string;
  bingoId: string;
  captainUserId: string;
  name: string;
  codeword: string;
  color: string | null;
  draftOrder: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamRosterEntry {
  user: PublicUser;
  isCaptain: boolean;
  isCoCaptain: boolean; // duo mode: captain's partner, shares captain permissions
  isDrafted: boolean; // joined via a draft pick, so mods can't remove them by hand
}

/** Team as shipped in the bingo shell: the row plus everyone on it. */
export interface TeamWithMembers extends Team {
  members: TeamRosterEntry[];
}

export interface ItemGroup {
  id: string;
  name: string;
  description: string | null;
  itemNames: string[];
}

/** A stored snapshot of one Wise Old Man competition's final results (issue #128). Never carries the raw participation data — this is a listing shape. */
export interface WomPastCompetition {
  id: string;
  guildId: string;
  womId: number;
  bingoId: string | null;
  title: string;
  metric: string;
  startsAt: string;
  endsAt: string;
  participantCount: number;
  fetchedAt: string;
  addedByUserId: string | null;
}

/**
 * One Claude connection to the admin MCP server (#293): an Admin's approval of one app, i.e. its refresh-token chain.
 * Lists only live ones (not revoked, not lapsed).
 */
export interface McpConnection {
  id: string;
  /** The name the app registered with, e.g. "Claude". */
  clientName: string;
  /** Where the app's sign-in came back to: claude.ai for Claude's apps, localhost:<port> for Claude Code. */
  redirectHost: string | null;
  connectedAt: string;
  lastUsedAt: string;
  /** Whose connection it is (named by Discord: a connection isn't in any bingo). */
  user: Omit<PublicUser, "rsn">;
}

/** One stored past competition's result for a single player, matched by RSN (issue #128). */
export interface PastBingoParticipation {
  competitionId: string;
  womId: number;
  bingoId: string | null;
  title: string;
  metric: string;
  startsAt: string;
  endsAt: string;
  gained: number;
  /** 1-based place by gained among every participant in the competition. */
  totalRank: number;
  totalParticipants: number;
  /** Place among the player's own team, by gained. Null when the competition isn't tied to a bingo or the player wasn't on a team in it. */
  teamRank: number | null;
  teamSize: number | null;
}

export type NodeKind = "ALL" | "ANY" | "COUNT" | "SUM" | "ITEM" | "MANUAL";

// One node in a bingo's DAG. Composite kinds (ALL/ANY/COUNT/SUM) fold their
// children (see engine.ts); ITEM/MANUAL are leaves that claims attach to.
// Any node may carry points, gated by pointsGateNodeId/submitGateNodeId.
//
// ITEM is a single-name leaf: complete as soon as one approved claim targets
// it. Quantity always lives one level up — SUM sums approved-claim
// quantities across its ITEM children (each times the child's `countsAs`)
// against its own `quantity` target;
// COUNT counts how many children are complete (also how "N distinct names"
// is expressed — COUNT(N) over N single-name leaves — see
// docs/item-quantity-model.md).
export interface GraphNode {
  id: string;
  bingoId: string;
  kind: NodeKind;
  label: string | null;
  description: string | null;
  notes: string | null;
  points: number;
  minCount: number | null; // COUNT only
  quantity: number | null; // SUM only
  itemName: string | null; // ITEM only
  /**
   * ITEM only (CONTEXT.md "Counts as"): inside a SUM, a claim of quantity q on this Item adds q × countsAs to the
   * SUM's total. Whole, from 1; 1 everywhere else (ANY/ALL/COUNT and a lone ITEM ignore it).
   */
  countsAs: number;
  /** This node's points stay 0 until the gate node also completes for the team. */
  pointsGateNodeId: string | null;
  /** Submissions targeting a leaf under this node are rejected until the gate node completes for the team. */
  submitGateNodeId: string | null;
  /** Display hint (CONTEXT.md "Pre-load"): Players may prepare it before the Bingo is Live, e.g. pre-load a chest. */
  allowsPreLoad: boolean;
  /** ITEM only (CONTEXT.md "Valued as"): claims here are priced as this item ÷ divisor, not as their own item. */
  valuedAs: ValuedAs | null;
  /**
   * A Task only (a tile node's direct child): each Player needs an approved Proof screenshot (CONTEXT.md) for it before
   * their drops on it count. Never set when its Tile requires one Tile-wide. See proof.ts.
   */
  requiresProof: boolean;
  /** What the Proof screenshot should show ("an empty supply cart"). */
  proofNote: string | null;
  /** In parent-relative sortOrder. Empty for leaves. */
  children: GraphNode[];
}

// Admin input shape for creating/replacing a subtree. `id` is optional and,
// when present, preserves an existing leaf's id so claims already pointing
// at it stay valid across an edit (see graphService.replaceSubtree). Picking
// an item group in the admin UI is a client-side expansion into several
// plain ITEM children (one per group member name) — there is no group
// reference on a node; see docs/item-quantity-model.md §6.
export interface GraphNodeInput {
  id?: string;
  kind: NodeKind;
  label?: string | null;
  description?: string | null;
  notes?: string | null;
  points?: number;
  minCount?: number;
  quantity?: number;
  itemName?: string | null;
  /** ITEM only, defaults to 1. See GraphNode.countsAs. */
  countsAs?: number;
  pointsGateNodeId?: string | null;
  submitGateNodeId?: string | null;
  allowsPreLoad?: boolean;
  valuedAs?: ValuedAs | null;
  requiresProof?: boolean;
  proofNote?: string | null;
  children?: GraphNodeInput[];
}

/** A Task's "Valued as" (CONTEXT.md): its claims' Drop value comes from `itemName` ÷ `divisor`. */
export interface ValuedAs {
  itemName: string;
  divisor: number;
  /** Where these claims come from ("Vardorvis"), shown next to the item. Optional. */
  source?: string | null;
}

/** "Ultor vestige ÷ 3" (just the item when ÷ 1), as the board editor and hover text show a Valued as. */
export function describeValuedAs(valuedAs: Pick<ValuedAs, "itemName" | "divisor">): string {
  return valuedAs.divisor === 1 ? valuedAs.itemName : `${valuedAs.itemName} ÷ ${valuedAs.divisor}`;
}

// The raw tiles row, as returned unnested (e.g. in mod submission rows).
export interface TileBase {
  id: string;
  bingoId: string;
  nodeId: string;
  name: string;
  imageUrl: string | null;
  categoryId: string | null;
  boardRow: number;
  boardCol: number;
  hasFreezePeriod: boolean;
  freezeDurationMinutes: number;
  notes: string | null;
  /** A Proof screenshot (CONTEXT.md) required Tile-wide; its Tasks then have none of their own. See proof.ts. */
  requiresProof: boolean;
  /** What the Proof screenshot should show ("an empty supply cart"). */
  proofNote: string | null;
  /** A Historical Bingo's own rules for the Tile, as the old site gave them (plain text); null otherwise. */
  rulesText: string | null;
  createdAt: string;
}

export interface Tile extends TileBase {
  node: GraphNode;
}

export interface Submission {
  id: string;
  teamId: string;
  /** The player the drop belongs to (credited for it). */
  submittedByUserId: string;
  /** Who uploaded it, when that isn't the same player: a teammate at a PC, or a mod. */
  postedByUserId: string | null;
  /** A drop, or a Proof screenshot (no claims, no points). See proof.ts. */
  kind: SubmissionKind;
  /** A proof only: its Tile, and its Task when the requirement is per-Task. */
  proofTileId: string | null;
  proofTaskId: string | null;
  status: SubmissionStatus;
  submittedAt: string;
  reviewedAt: string | null;
  reviewedByUserId: string | null;
  reviewerNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What a Historical Bingo's Submission shows in place of a screenshot that's still to be uploaded. */
export const SCREENSHOT_NOT_UPLOADED = "Screenshot not uploaded yet";

/** A Historical Bingo's screenshot that was imported but whose file isn't uploaded yet (#320). */
export function isScreenshotPending(s: { storageUrl: string } | undefined): boolean {
  return s !== undefined && s.storageUrl === "";
}

export interface SubmissionScreenshot {
  id: string;
  submissionId: string;
  /** `proof` is a Proof screenshot's (CONTEXT.md). */
  screenshotType: "main" | "proof" | "bank" | "collection_log" | "other";
  /** Empty while a Historical Bingo's screenshot is still to be uploaded (isScreenshotPending). */
  storageUrl: string;
  /** A Historical Bingo's only: the screenshot's key in its import bundle. */
  historicalKey?: string | null;
  scrapeStatus: "pending" | "processing" | "completed" | "failed";
  extractedText: string | null;
  codewordVerified: boolean | null;
  detectedItemName: string | null;
  scrapedAt: string | null;
  uploadedAt: string;
}

// One drop allocated to a requirement leaf. itemName is null for MANUAL leaves.
export interface Claim {
  id: string;
  submissionId: string;
  nodeId: string;
  itemName: string | null;
  quantity: number;
  /** What the drop was worth in GP when submitted (CONTEXT.md "Drop value"); null when it has none (yet). */
  gpValue: number | null;
}

export type MinimalUser = Pick<User, "id" | "discordUsername" | "discordGlobalName" | "discordGuildNick" | "rsn">;

/** The reactions a player can leave on a teammate's submission, in the order they're shown. */
export const SUBMISSION_REACTIONS = ["🔥", "🎉", "😂", "💀", "👀"] as const;
export type SubmissionReaction = (typeof SUBMISSION_REACTIONS)[number];
/** What each reaction is called in words: in labels and the audit log, where an emoji would be the device's font. */
export const SUBMISSION_REACTION_NAMES: Record<SubmissionReaction, string> = { "🔥": "fire", "🎉": "party popper", "😂": "laughing", "💀": "skull", "👀": "eyes" };

/** One emoji on a submission and who left it, oldest first. Only emojis someone has used are listed. */
export interface SubmissionReactionGroup {
  emoji: SubmissionReaction;
  users: MinimalUser[];
}

export interface SubmissionDetails {
  submission: Submission;
  screenshots: SubmissionScreenshot[];
  claims: Claim[];
  submittedByUser: MinimalUser | null;
  /** Set only when someone else posted it for `submittedByUser`. */
  postedByUser: MinimalUser | null;
  /** Teammates' reactions, in SUBMISSION_REACTIONS order. Missing from a copy cached before reactions existed. */
  reactions?: SubmissionReactionGroup[];
}

/** `resolved` = fixed; `closed` = deliberately not implemented (usually with a reason in `resolutionMessage`). */
export type BugReportStatus = "open" | "resolved" | "closed";

// Submitted from the header button on any page. bingoId is a best-effort tag
// (resolved server-side from the reporter's page URL) — null when reported
// off-bingo (bingo list, site admin).
export interface BugReport {
  id: string;
  bingoId: string | null;
  reporterUserId: string;
  description: string;
  pageUrl: string | null;
  userAgent: string | null;
  /** The theme and palette the reporter was looking at, e.g. "comic · Blackout (dark, system)". Null on older reports. */
  palette: string | null;
  status: BugReportStatus;
  /** Whoever last moved it away from `open` (to resolved or closed). Null while open. */
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  /** Optional note from whoever resolved/closed it, shown to the reporter. Null while open or if reopened. */
  resolutionMessage: string | null;
  createdAt: string;
}

export interface BugReportWithReporter extends BugReport {
  reporter: MinimalUser | null;
  /** Whoever last moved it away from `open`, for attributing the resolutionMessage. Null while open. */
  resolvedByUser: MinimalUser | null;
}

// Minimal display info for a leaf a submission's claims touched — enough for
// the review queue to label each claim without fetching the whole board graph.
export interface ClaimedLeaf {
  id: string;
  kind: NodeKind;
  label: string | null;
  /** Why an item claimed here has the Drop value it does, when the Task has a Valued as. */
  valuedAs: ValuedAs | null;
}

export interface ModSubmissionRow extends SubmissionDetails {
  leaves: ClaimedLeaf[];
  /** The Tile its claims are on; a proof's own Tile. */
  tile: TileBase;
  team: Pick<Team, "id" | "name" | "color">;
  /** A proof only: its Task's label, when the requirement is per-Task. */
  proofTaskLabel: string | null;
  /** A drop only: the Parts of its Tile its claims fall under, in board order (more than one when a claimed Item is shared). */
  partLabels: string[];
  /** A drop only: one per Proof screenshot requirement its claims fall under, with its Player's proofs and flag. */
  proofChecks: ProofCheck[];
  /** The Moderator or Admin who reviewed it. Null while pending, and when nobody was recorded (an imported Historical one). */
  reviewedByUser: MinimalUser | null;
  /** A pending drop only: a line for each claimed Item that would add nothing, its Parts being complete for the Team already. */
  alreadyComplete: string[];
}

// Derived cache: one row per node currently COMPLETE for a team (see
// engine.ts / graphService.rebuildTeamState). Soft statuses
// (in_progress/pending_approval) are never stored — the board read path
// derives them from the team's submissions.
export interface TeamNodeState {
  nodeId: string;
  completedAt: string;
  pointsAwarded: number;
}

export interface PointAdjustment {
  id: string;
  teamId: string;
  bingoId: string;
  amount: number;
  reason: string;
  createdByUserId: string;
  createdAt: string;
}

export interface TeamProgressSummary {
  nodeStates: TeamNodeState[];
  adjustments: PointAdjustment[];
  totalPoints: number;
  // Everyone on the team who has raised a hand for a part of a tile. Same
  // visibility as the rest of the team's progress.
  interests: TileInterest[];
}

/** A team member saying "I'll take this part" of a tile. */
export interface TileInterest {
  tileId: string;
  /** The task node (a direct child of the tile's root) the hand is raised on. */
  taskId: string;
  user: AvatarUser;
  createdAt: string;
}

export interface ScreenshotAnalysis {
  codewordFound: boolean;
  codeword: string;
  extractedText: string[];
  detectedMatch: { tileId: string; tileName: string; nodeId: string; itemName: string } | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// API response envelopes, matching routes/*.ts exactly
// ---------------------------------------------------------------------------

export interface BingoListResponse {
  bingos: Bingo[];
}

export interface BingoShellResponse {
  /**
   * `effectiveStartsAt`: when the bingo counts as started — the start date set in the settings, or if there is
   * none, when it was last put live (null if neither). Tile freezes and "submissions open" run from it.
   */
  bingo: Bingo & { effectiveStartsAt: string | null };
  categories: TileCategory[];
  teams: TeamWithMembers[];
  isMod: boolean;
  myTeam: Team | null;
  paidSignupCount: number;
  potTotal: number;
  // True once anyone has ever signed up; the signup mode is locked from then on.
  hasSignups: boolean;
  /** What this viewer may see (CONTEXT.md "Player"). Without `canSee` the shell is only the landing data: no teams, no categories. */
  viewer: BingoViewerAccess;
  /** A Finished Bingo's Wrapped (CONTEXT.md) has been published: the Board's "Your Bingo Wrapped" banner. */
  wrappedPublished: boolean;
  /** A Historical Bingo's (CONTEXT.md) recorded features, deciding what's shown and what's "not recorded"; null for any other Bingo. */
  historical: HistoricalRecorded | null;
}

/**
 * One viewer's standing in a Bingo. `canSee`: a Player, a Moderator, an Admin, or anyone once it's Finished. `isCut`:
 * an active Signup left out of the Draft, from the Draft stage on (only while they can't see the Bingo).
 */
export interface BingoViewerAccess {
  canSee: boolean;
  isPlayer: boolean;
  isCut: boolean;
  /** The Team the viewer was taken off by Remove from Team (CONTEXT.md "Team"), when that's why they can't see it. */
  removedFromTeam: string | null;
}

export interface BoardLine extends BingoLine {
  node: GraphNode;
}

/**
 * A Tile as Players and Captains get it while the Tiles are sealed (CONTEXT.md "Sealed Tiles"): what the sealed
 * board shows, and nothing about what completing it takes (no node tree, notes, item names or points).
 */
export interface SealedTile {
  id: string;
  name: string;
  imageUrl: string | null;
  categoryId: string | null;
  boardRow: number;
  boardCol: number;
  hasFreezePeriod: boolean;
  freezeDurationMinutes: number;
}

/** A line on a sealed board: which Tiles it runs through, without its bonus points. */
export interface SealedLine {
  id: string;
  lineType: BingoLine["lineType"];
  lineIndex: number;
  tileIds: string[];
}

export interface SealedBoardResponse {
  sealed: true;
  tiles: SealedTile[];
  lines: SealedLine[];
}

/** The full board: what Moderators and Admins always get, and everyone once the Tiles aren't sealed. */
export interface BoardResponse {
  sealed: false;
  tiles: Tile[];
  lines: BoardLine[];
  /**
   * Each Tile's Tags (CONTEXT.md "Tag"), its Parts' included, by Tile id: only for the board's search to match, never
   * shown. A sealed board has none.
   */
  tileTags: Record<string, string[]>;
}

/** What GET /:slug/board answers a given viewer. */
export type ViewerBoardResponse = BoardResponse | SealedBoardResponse;

export interface TeamSubmissionsResponse {
  submissions: SubmissionDetails[];
}

export interface ModSubmissionsResponse {
  submissions: ModSubmissionRow[];
}

/**
 * A rule of the Submit flow that an edit breaks (CONTEXT.md "Submission", Editing). An edit isn't refused for one:
 * the Moderator is shown it and can save anyway. Only what the edit itself brings is listed, not what was already so.
 */
export type EditWarningCode = "exclusive" | "gate" | "frozen" | "proof_not_required" | "before_start" | "after_end" | "already_complete";
export interface EditWarning {
  code: EditWarningCode;
  /** Player-facing, in the Submit flow's own words where it has them. */
  message: string;
}

/** The whole form of the mod queue's Edit: `PUT /api/bingos/:slug/mod/submissions/:id`. Screenshots and Team aren't editable. */
export interface EditSubmissionInput {
  /** The submission's updatedAt when the form was opened (ISO): refused with 409 when it has changed since. */
  expectedUpdatedAt: string;
  /** Who it is credited to: a Player of its Team. */
  submittedByUserId: string;
  /** ISO; not in the future. */
  submittedAt: string;
  status: SubmissionStatus;
  /** Ignored (cleared) when the status is pending: a pending Submission has no review. */
  reviewerNotes: string | null;
  kind: SubmissionKind;
  /** kind "drop": at least one, every leaf (ITEM or MANUAL) on one Tile, none twice. The item name comes from the leaf. */
  claims?: { nodeId: string; quantity: number }[];
  /** kind "proof": its Tile, and its Task when the requirement is per-Task. */
  proofTileId?: string;
  proofTaskId?: string | null;
  /** Save even with warnings. Without it, any warning refuses the save with 422 (EditSubmissionRefusal). */
  force?: boolean;
}

export interface EditSubmissionResponse {
  submission: Submission;
  /** The warnings it was saved over (empty when there were none). */
  warnings: EditWarning[];
}

/** The 422 body when an edit has warnings and wasn't forced. */
export interface EditSubmissionRefusal {
  error: string;
  code: "edit_warnings";
  warnings: EditWarning[];
}

export interface PendingCountResponse {
  count: number;
}

export interface MeResponse {
  user: User;
  devMode: boolean;
  /** The viewer is an Owner (CONTEXT.md): a site admin listed in ADMIN_DISCORD_IDS. False while their admin powers are off. */
  isOwner: boolean;
  /** Dev only: the viewer is an admin who switched their admin powers off, so `user.isAdmin` reads false. */
  devAdminOff: boolean;
  /** SITE_DORMANT: the site is resting between Bingos and only Site Admins can write. */
  siteDormant: boolean;
}

/**
 * Site admin > Site admins (GET /api/admin/site-admins): the Owners, in ADMIN_DISCORD_IDS order, each with their account,
 * or null for an id that has never signed in; then every other site admin, alphabetical.
 */
export interface SiteAdminsResponse {
  owners: { discordId: string; user: User | null }[];
  admins: User[];
}

export interface CreateSubmissionResponse {
  submission: Submission;
}

export interface CreatePointAdjustmentPayload {
  amount: number;
  reason: string;
}

export interface CreatePointAdjustmentResponse {
  adjustment: PointAdjustment;
}

export interface ClaimInput {
  nodeId: string;
  itemName?: string;
  quantity?: number;
}

export interface CreateSubmissionPayload {
  claims: ClaimInput[];
  screenshotUrl: string;
}

export interface ReviewSubmissionResponse {
  submission: Submission;
  /** Every leaf node the submission's claims touched. */
  nodeIds: string[];
  /** Nodes (any kind, anywhere in the graph) newly completed by this approval. Empty/absent on reject. */
  newlyCompletedNodeIds?: string[];
  /** Nodes that stopped being complete when an approval was undone. Absent on approve/reject. */
  uncompletedNodeIds?: string[];
  /** Net points change: positive on approve, zero or negative on undo, absent on reject. */
  pointsDelta?: number;
}

/**
 * "select" is a single choice (shown as radio buttons) and "multiselect" is any number of choices (checkboxes), both
 * from `optionsJson`. A multiselect answer is stored as a JSON list (see signupAnswers.ts). "member" is a Member pick:
 * one or several clan members, stored as a JSON list of their user ids (see signupAnswers.ts).
 */
export type SignupQuestionType = "text" | "textarea" | "select" | "multiselect" | "boolean" | "member";

/**
 * Who, besides the player who answered, can see a question's answers: that level and up (captains < mods < admins).
 * "captains" is the default and means every role that sees answers at all (team leads in the draft, mods, admins).
 */
export const QUESTION_VISIBILITIES = ["captains", "mods", "admins"] as const;
export type QuestionVisibility = (typeof QUESTION_VISIBILITIES)[number];

/** The level someone looks at other players' answers from: a team lead, a bingo moderator, or a site admin. */
export type AnswerViewer = "captain" | "mod" | "admin";

const VISIBILITY_RANK: Record<QuestionVisibility, number> = { captains: 0, mods: 1, admins: 2 };
const VIEWER_RANK: Record<AnswerViewer, number> = { captain: 0, mod: 1, admin: 2 };

export function canSeeAnswers(visibility: QuestionVisibility, viewer: AnswerViewer): boolean {
  return VIEWER_RANK[viewer] >= VISIBILITY_RANK[visibility];
}

/**
 * Which form a question is on: the signup form, or the Feedback form (CONTEXT.md "Feedback form") of a Finished Bingo.
 * Both are built from the same question settings; `visibility` is signup-only and `audience` feedback-only.
 */
export const QUESTION_FORMS = ["signup", "feedback"] as const;
export type QuestionForm = (typeof QUESTION_FORMS)[number];

/**
 * Who answers a Feedback question (CONTEXT.md "Feedback question"): every Player, or only the Captains (both halves of a
 * Duo leading a Team count), whose answers are kept apart as their Captain response. Not visibility, which is who reads
 * a signup answer.
 */
export const FEEDBACK_AUDIENCES = ["all", "captains"] as const;
export type FeedbackAudience = (typeof FEEDBACK_AUDIENCES)[number];

export interface SignupQuestion {
  id: string;
  bingoId: string;
  /** The form it's on. */
  form: QuestionForm;
  /** Feedback questions only (always "all" on a signup question): who answers it. */
  audience: FeedbackAudience;
  prompt: string;
  /** Plain text shown under the question on the signup form, when set. */
  helperText: string | null;
  type: SignupQuestionType;
  optionsJson: string | null;
  /** Choice questions only: players can pick Other and write their own answer instead of (or besides) an option. */
  allowOther: boolean;
  /** Member pick only: several members may be picked (otherwise one). */
  multiplePicks: boolean;
  /** Member pick with several only: the most that may be picked, or null for no limit. */
  maxPicks: number | null;
  required: boolean;
  sortOrder: number;
  /** Signup questions only (a Feedback question has none: Moderators and Admins read every answer). */
  visibility: QuestionVisibility;
}

/** The longest helper text a question may carry. */
export const MAX_QUESTION_HELPER_TEXT = 500;

export type SignupStatus = "active" | "withdrawn";

export interface Signup {
  id: string;
  bingoId: string;
  userId: string;
  rsn: string;
  /** IANA zone name. Null on signups from before it was asked (until confirmed/set), and in the draft pool for anyone who can't see answers. */
  timezone: string | null;
  womId: string | null;
  rsnVerified: boolean;
  /** On a Borrowed account (CONTEXT.md "Signup"): `rsn` and `womId` are an account an Admin set them to play on. */
  accountBorrowed: boolean;
  status: SignupStatus;
  buyinReceivedAt: string | null;
  buyinCollectedByUserId: string | null;
  buyinRecordedByUserId: string | null;
  createdAt: string;
}

export interface SignupAnswer {
  id: string;
  signupId: string;
  questionId: string;
  value: string;
}

export interface SignupAnswerInput {
  questionId: string;
  value: string;
}

// ---------------------------------------------------------------------------
// Feedback (CONTEXT.md "Feedback form"; docs/adr/0002-anonymous-feedback.md). Nothing here names a user: a response is
// anonymous to everyone, and no type below carries an id, a user or a time that could link one to its Player.
// ---------------------------------------------------------------------------

/** One answer on a Feedback form, in the same stored form as a signup answer (see signupAnswers.ts). */
export interface FeedbackAnswer {
  questionId: string;
  value: string;
}

/**
 * Why a Feedback form that's open to someone can't take answers on this server: "not_configured", FEEDBACK_SECRET isn't
 * set; "key_changed", the Bingo's responses were saved with a different FEEDBACK_SECRET, so nobody's earlier answers can be
 * found and new ones would count Players twice (docs/adr/0002-anonymous-feedback.md).
 */
export type FeedbackUnavailable = "not_configured" | "key_changed";

/**
 * GET /api/bingos/:slug/feedback: the Feedback form as the viewer sees it. `open` is whether they can answer right now:
 * the Bingo is Finished and they're a Player (a reopened Bingo closes it, keeping the answers). Closed, there are no
 * questions or answers. `questions` are the ones they answer, in order: every All Players question, and for a Captain
 * the Captains-only ones too (each has its `audience`). `answers` is their own Feedback response and `captainAnswers`
 * their Captain response (a Captain only); `responded` / `respondedAsCaptain` are whether they've given each.
 * `unavailable` is set, with `open` false, when the form would be open to them but this server can't take answers.
 */
export interface FeedbackFormResponse {
  open: boolean;
  unavailable: FeedbackUnavailable | null;
  isCaptain: boolean;
  questions: SignupQuestion[];
  answers: FeedbackAnswer[];
  captainAnswers: FeedbackAnswer[];
  responded: boolean;
  respondedAsCaptain: boolean;
}

/**
 * PUT /api/bingos/:slug/feedback: the Player's whole Feedback response and, for a Captain, their Captain response. Each
 * replaces what was saved; one left out is left as it is (a Captain can answer only their own questions).
 */
export interface FeedbackSubmission {
  answers?: FeedbackAnswer[];
  captainAnswers?: FeedbackAnswer[];
}

/** How many responses picked one option of a choice (or yes/no) question. Other, with whatever was written, counts as "Other". */
export interface FeedbackOptionTotal {
  option: string;
  count: number;
}

/** One list of responses in the results: Feedback responses or Captain responses. */
export interface FeedbackResultList {
  count: number;
  /** In a fixed shuffled order, never the order they came in. Answers as the form served them (member picks named). */
  responses: { answers: FeedbackAnswer[] }[];
  /** Per question id, for the single choice, multiple choice and yes/no questions that list has. */
  totals: Record<string, FeedbackOptionTotal[]>;
}

/**
 * GET /api/bingos/:slug/mod/feedback: the Feedback results (Moderators and Admins). `unavailable`: why Players can't
 * answer this form on this server right now, if they can't (results are shown either way).
 */
export interface FeedbackResultsResponse {
  questions: SignupQuestion[];
  unavailable: FeedbackUnavailable | null;
  feedback: FeedbackResultList;
  captain: FeedbackResultList;
}

export interface MySignupResponse {
  signup: Signup | null;
  answers: SignupAnswer[];
  // The bingo warns leftovers and this signup is currently one of them.
  atRisk: boolean;
  caCurrent: CombatAchievementStats | null;
  caPeak: CombatAchievementStats | null;
  // Null until the fire-and-forget WOM/RuneProfile fetch stamps the row —
  // the signup form uses this to tell Looking up apart from Unknown.
  statsFetchedAt: string | null;
  // The Team this player leads (Captain or co-captain), if any: they can't unpair or withdraw themselves, an admin has to.
  leadsTeam: string | null;
}

// A tectonic-api-linked RSN.
export interface TectonicRsn {
  rsn: string;
  womId: string;
}

export interface MyTectonicRsnsResponse {
  // False when the integration isn't configured — isMember/rsns are
  // meaningless in that case and no membership gating should apply.
  enabled: boolean;
  // Only meaningful when enabled: true. False means the signer isn't a
  // registered member of the clan's tectonic-api guild (or the lookup
  // failed — tectonic-api never distinguishes the two).
  isMember: boolean;
  rsns: TectonicRsn[];
}

export interface RosterEntry {
  signup: Signup;
  user: PublicUser;
  answers: SignupAnswer[];
  // Only populated by the mod-facing roster (GET .../mod/signups) — who
  // marked buy-in received for this signup. Absent from other RosterEntry
  // uses like the captain-candidates list.
  collectedByUser?: PublicUser | null;
  // Duo mode, mod roster only: the accepted pairing this player is in.
  pairing?: SignupPairing | null;
  // Duo mode, mod roster only: this player's own outstanding request to pair with someone, before it's been
  // accepted/declined. `target` is resolved the same as MyPairingResponse's own `outgoing.target`.
  outgoingPairingRequest?: { pairing: SignupPairing; target: PairingParty } | null;
  // Mod roster only: undrafted and cut from the draft as things stand (see CutMode).
  cut?: boolean;
  // Mod roster only: clan standing from tectonic-api; null when the player
  // isn't registered there or the lookup was unavailable.
  tectonicProfile?: TectonicProfile | null;
  caCurrent?: CombatAchievementStats | null;
  caPeak?: CombatAchievementStats | null;
  womStats?: WomPlayerStats | null;
  // Mod roster only: the player's Restrictions in this bingo (CONTEXT.md "Restriction"), oldest first.
  restrictions?: RestrictionEntry[];
  // Mod roster only: whether the viewer may restrict this player now (an Admin anyone but an Admin, a Moderator only
  // Captains and Players).
  restrictable?: boolean;
}

// ---------------------------------------------------------------------------
// Clan profile (tectonic-api GET /guilds/:id/users/:ids), trimmed to what the
// draft room and mod roster show. Fetched live, never persisted.
// ---------------------------------------------------------------------------

export interface TectonicProfile {
  points: number;
  rank: number; // 1-based standing in the clan by points
  tier: { name: string; icon: string | null } | null; // icon: URL, Discord emoji `<:name:id>`, or rank slug
  achievements: { name: string; thumbnail: string }[]; // sorted by display order
  records: TectonicProfileRecord[];
  events: { name: string; placement: number; solo: boolean }[]; // only placements that scored points
}

// A clan record the player currently holds (as runner or teammate) that still
// places on the clan leaderboard.
export interface TectonicProfileRecord {
  displayName: string; // boss/activity
  category: string;
  solo: boolean;
  valueType: string; // "time" (OSRS game ticks, 0.6s each) or "depth"
  value: number;
  date: string;
  teamSize: number;
  position: number; // 1 = clan best for that boss
}

// ---------------------------------------------------------------------------
// Duo signups
// ---------------------------------------------------------------------------

export type PairingStatus = "pending" | "accepted" | "declined" | "cancelled" | "dissolved" | "left";

export interface SignupPairing {
  id: string;
  bingoId: string;
  requesterUserId: string;
  targetDiscordId: string;
  status: PairingStatus;
  createdByUserId: string;
  createdAt: string;
  respondedAt: string | null;
}

// A clan member who can be requested as a duo partner. `user` is null until
// they've logged into the site, so the client falls back to the RSNs.
export interface PartnerCandidate {
  discordId: string;
  rsns: string[];
  user: PublicUser | null;
}

/**
 * Someone a Member pick question can pick: a clan member who has logged in. `name` is the RSN of their latest signup
 * (in any bingo), or their Discord name if they've never signed up; search matches either.
 */
export interface PickableMember {
  userId: string;
  name: string;
  discordName: string;
}

export interface PickableMembersResponse {
  members: PickableMember[];
}

export interface PartnerCandidatesResponse {
  candidates: PartnerCandidate[];
}

/** Someone signed up for a duo bingo who has no partner yet: who a player can still pair with. */
export interface UnpairedSignup {
  userId: string;
  discordId: string;
  rsn: string;
  /** They've asked someone to pair and are waiting on the reply (not who: that's between the two of them). */
  waiting: boolean;
}

export interface UnpairedSignupsResponse {
  players: UnpairedSignup[];
}

// One side of a pairing as the other side should see them. `user` is null
// until they've logged in; `rsn` is set once they've signed up for this bingo.
// `name` is what to show: signup RSN, else clan-roster RSN, else Discord name,
// else the raw Discord id.
export interface PairingParty {
  discordId: string;
  user: MinimalUser | null;
  rsn: string | null;
  name: string;
}

export interface MyPairingResponse {
  // Accepted pair, if any.
  partner: ({ pairing: SignupPairing } & PairingParty) | null;
  // The single pending request the player has made.
  outgoing: { pairing: SignupPairing; target: PairingParty } | null;
  // Pending requests made to the player.
  incoming: { pairing: SignupPairing; requester: PairingParty }[];
  // Why the player is currently unpaired: a partner declined (shown only to whoever was declined), a partner
  // withdrew their signup ("dissolved"), or either half ended the pairing directly while staying signed up
  // ("left" — shown to both, since the row doesn't record which of them it was).
  lastOutcome: { status: "declined" | "dissolved" | "left"; other: PairingParty } | null;
}

export interface RosterResponse {
  signups: RosterEntry[];
}

export interface CaptainCandidatesResponse {
  candidates: RosterEntry[];
  // A duo bingo's Teams not led by a pair (a Captain alone, or with someone other than their partner): the move into
  // the Draft is refused until they're fixed. Always empty for a solo bingo.
  teamsNotLedByPairs: string[];
}

// The raw bingo_lines row. Points live on the referenced node (see BoardLine).
export interface BingoLine {
  id: string;
  bingoId: string;
  nodeId: string;
  lineType: "row" | "column" | "diagonal" | "custom";
  lineIndex: number;
}

export interface BingoModerator {
  id: string;
  bingoId: string;
  userId: string;
  createdAt: string;
  user: PublicUser;
}

/** One of a Bingo's Staff (CONTEXT.md "Staff"), as the admin page lists them. */
export type BingoStaff = BingoModerator;

/**
 * One active signup on the Buy-ins page (view_buyins): only what collecting its Buy-in needs, its RSN (user.rsn) and
 * Discord name, and never its signup answers, stats or Pick Ratings.
 */
export interface BuyinEntry {
  signupId: string;
  user: PublicUser;
  receivedAt: string | null;
  collectedBy: PublicUser | null;
  recordedBy: PublicUser | null;
}

/** GET /api/bingos/:slug/buyins: the signups, and who can be recorded as having collected a Buy-in (Moderators and Staff). */
export interface BuyinsResponse {
  buyins: BuyinEntry[];
  collectors: PublicUser[];
}

export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  isCaptain: boolean;
  joinedAt: string;
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

export interface DraftPick {
  id: string;
  bingoId: string;
  pickNumber: number;
  teamId: string;
  userId: string;
  pickedByUserId: string;
  createdAt: string;
  user: MinimalUser;
  rsn: string; // the drafted player's RSN for this bingo
}

export interface WomPlayerStats {
  ehb: number; // efficient hours bossed
  ehp: number; // efficient hours played
}

// Official OSRS Combat Achievement reward tier, derived from RuneProfile
// task completions (points + the Grandmaster all-tasks exception). Null on
// the wire means Unknown — no RuneProfile data — not the same as None (0 points).
export const COMBAT_ACHIEVEMENT_TIERS = ["none", "easy", "medium", "hard", "elite", "master", "grandmaster"] as const;
export type CombatAchievementTier = (typeof COMBAT_ACHIEVEMENT_TIERS)[number];

export const COMBAT_ACHIEVEMENT_TIER_LABEL: Record<CombatAchievementTier, string> = {
  none: "None",
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
  elite: "Elite",
  master: "Master",
  grandmaster: "Grandmaster",
};

export interface CombatAchievementStats {
  tier: CombatAchievementTier;
  points: number;
}

// Points at which each reward tier starts (OSRS wiki). Kept here so the client can place a player inside their tier.
export const CA_TIER_MIN_POINTS: Record<CombatAchievementTier, number> = {
  none: 0,
  easy: 41,
  medium: 169,
  hard: 436,
  elite: 1100,
  master: 1965,
  grandmaster: 2697,
};
export const CA_SUB_LEVELS = ["low", "medium", "high"] as const;
export type CombatAchievementSubLevel = (typeof CA_SUB_LEVELS)[number];

/**
 * Low/medium/high: which third of its tier's points range the player is in (Easy..Master run up to the next tier's
 * threshold). Grandmaster has no upper bound to split, and None and Unknown have no tier to be in: all null.
 */
export function caSubLevel(stats: CombatAchievementStats | null | undefined): CombatAchievementSubLevel | null {
  if (!stats || stats.tier === "none" || stats.tier === "grandmaster") return null;
  const start = CA_TIER_MIN_POINTS[stats.tier];
  const end = CA_TIER_MIN_POINTS[COMBAT_ACHIEVEMENT_TIERS[COMBAT_ACHIEVEMENT_TIERS.indexOf(stats.tier) + 1]!];
  const index = Math.floor(((stats.points - start) / (end - start)) * CA_SUB_LEVELS.length);
  return CA_SUB_LEVELS[Math.min(Math.max(index, 0), CA_SUB_LEVELS.length - 1)]!;
}

// Unified account type — sourced from RuneProfile when it has the player
// set up there (it distinguishes group ironman variants; WOM just reports
// "ironman" for a GIM member), falling back to WOM's coarser type when
// RuneProfile doesn't know the player (not everyone runs the RuneProfile
// RuneLite plugin, but WOM sync is far more common). WOM's four raw values
// (regular/ironman/hardcore/ultimate) map onto this same enum — see
// womService.ts's parseAccountType.
export type AccountType = "normal" | "ironman" | "ultimate_ironman" | "hardcore_ironman" | "group_ironman" | "hardcore_group_ironman" | "unranked_group_ironman" | "unknown";

export interface DraftPoolEntry {
  signup: Signup;
  user: MinimalUser;
  answers: SignupAnswer[] | null; // null unless the requester is a mod or captain
  // Null when signup.womId is unset, the WOM lookup failed, or the response
  // didn't have the fields expected — never distinguishes those cases.
  womStats: WomPlayerStats | null;
  // RuneProfile (by RSN) ?? WOM (by womId) ?? null. See AccountType.
  accountType: AccountType | null;
  // Official CA reward tier for the signed-up RSN. Null = Unknown (no RuneProfile).
  caCurrent: CombatAchievementStats | null;
  // Max CA reward tier across currently Tectonic-linked RSNs. Null = none of
  // those accounts have RuneProfile data. Never names the peak alt.
  caPeak: CombatAchievementStats | null;
  // Live clan standing; null when unregistered with the clan bot or when
  // tectonic-api was unavailable (see DraftState.tectonicUnavailable).
  tectonicProfile: TectonicProfile | null;
}

// GET /:slug/account-types: each active signup's account type by user id (players with none known are left out).
export interface AccountTypesResponse {
  accountTypes: Record<string, AccountType>;
}

// One player's card, opened from any name on the page (GET /:slug/players/:userId).
// Same fields the draft pool carries, resolved for a single user.
export interface PlayerProfile {
  user: MinimalUser;
  rsn: string | null; // their signup RSN for this bingo; null when they never signed up
  signupId: string | null; // their active Signup in this bingo, for an Admin's actions on it; null without one
  accountBorrowed: boolean; // their Signup is on a Borrowed account (CONTEXT.md "Signup"): `rsn` is that account's
  accountType: AccountType | null;
  womStats: WomPlayerStats | null;
  caCurrent: CombatAchievementStats | null;
  caPeak: CombatAchievementStats | null;
  profile: TectonicProfile | null;
  answers: SignupAnswer[] | null; // null unless the viewer is a mod or team lead
  tectonicUnavailable: boolean;
  // Matched by RSN against every stored past WOM competition (issue #128),
  // newest first. Best-effort: only covers competitions where one of this
  // user's signup RSNs (any bingo, past or present) appears in the roster.
  pastBingoStats: PastBingoParticipation[];
  // Earned / total switched-on Achievements (CONTEXT.md "Achievement") for this bingo — count only, never which
  // ones: other players' individual Achievements stay personal. Null when the feature is switched off.
  achievements: AchievementCount | null;
  // Their roles and Restrictions in this bingo, and what the viewer may do about them (PlayerAccess): only for a viewer
  // who moderates the bingo, null for everyone else.
  access: PlayerAccess | null;
}

export interface DraftTeam extends Team {
  captainRsn: string; // captains aren't in `picks` (assigned pre-draft, not drafted) — this is the only source for their RSN
  coCaptain: { userId: string; rsn: string } | null; // duo mode: joined with the captain, also not in `picks`
  // Everyone on the Team now but its Captain and co-captain. After the Draft this drifts from `picks`, which stay as
  // drafted: a Late signup or a moved Player joins without a pick, and Remove from Team leaves the pick behind.
  members: { userId: string; rsn: string; user: MinimalUser }[];
}

// What a single pick drafts: one player, or a duo pair that stays together.
export interface DraftUnit {
  pairingId: string | null;
  entries: DraftPoolEntry[];
  cut: boolean; // cut from the draft as things stand (see CutMode): never drafted
}

// What every team drafts under the bingo's CutMode: the same number of pairs and of singles each.
export interface DraftShares {
  pairs: number;
  singles: number;
}

// GET /mod/draft/cuts: who is cut as things stand, for the confirmation before the draft stage.
export interface DraftCutPreview {
  cutMode: CutMode;
  teamCount: number;
  // Null with no cuts ("none") or fewer than two teams.
  shares: DraftShares | null;
  // Newest first; a pair is one entry with both names.
  cut: { names: string[]; pair: boolean }[];
}

// ---------------------------------------------------------------------------
// Cut review (CONTEXT.md "Cut review", "Avoidable cut", "Unavoidable cut")
// ---------------------------------------------------------------------------

/**
 * One change a Cut review plan may propose, in order of preference: pair two singles, split a pair, or add/remove
 * one Team. Never switches the Draft cuts setting (CutMode) — see server/src/services/cutPlanner.ts.
 */
export type CutChange =
  | { kind: "pair"; userIds: [string, string] }
  | { kind: "split"; pairingId: string }
  // A plan never names who captains an added Team or which Team goes; an admin-edited list being scored may, and
  // then the score is exact (the Captain, and their partner, leave the pool; a removed Team's members rejoin it).
  | { kind: "addTeam"; captainUserId?: string }
  | { kind: "removeTeam"; teamId?: string };

/** A CutChange as actually applied: an added Team needs its Captain chosen, a removed Team needs which one. */
export type AppliedCutChange =
  | { kind: "pair"; userIds: [string, string] }
  | { kind: "split"; pairingId: string }
  | { kind: "addTeam"; captainUserId: string }
  | { kind: "removeTeam"; teamId: string };

/** The fewest-cut-players plan a Cut review proposes, or the result of scoring an admin-edited change list against the current roster. */
export interface CutReviewPlan extends CutReviewScore {
  changes: CutChange[];
}

/**
 * How many players a change list leaves cut. A Team change whose pick is still open (no Captain / Team chosen) can
 * go several ways: `cutPlayers` is then the best of them and `cutPlayersMax` the worst. `pickOptions` has the count
 * for every pick, made or not — keyed by the added Team's Captain (userId) or the removed Team (teamId).
 */
export interface CutReviewScore {
  cutPlayers: number; // players cut once every change is applied (best case over an open Team pick)
  cutPlayersMax: number; // worst case over an open Team pick; equals cutPlayers otherwise
  cutPlayersNow: number; // players cut as things stand, before any change
  pickOptions: Record<string, number> | null; // players cut per pick of the Team change; null without one
}

// GET /mod/draft/cut-review: the plan a Cut review proposes, plus the Avoidable/Unavoidable split it implies — for
// the Signups tab notice ("Some cuts can be avoided. Review cuts") and the move-to-Draft confirmation. Visible to
// any mod; only Admins get the "Review cuts" button (see cutReviewService.ts).
export interface CutReviewPreview {
  plan: CutReviewPlan;
  avoidableCount: number; // plan.cutPlayersNow - plan.cutPlayers
  unavoidableCount: number; // plan.cutPlayers
  // A review has been applied since the roster last changed, so the move into the Draft needn't go through another.
  reviewed: boolean;
  // Who the plan's ids refer to, and what the Cut review modal lets the admin pick from.
  pool: CutReviewPool;
}

/**
 * The undrafted pool a Cut review plans over, by name: its singles (any of whom can be paired), its pairs (any of
 * which can be split: a Captain's pair is on a Team, never in the pool) and the Teams (any of which can be removed).
 * Captains of an added Team are picked from the singles and pairs.
 */
export interface CutReviewPool {
  singles: { userId: string; rsn: string; region: TimeZoneRegion | null }[]; // oldest signup first
  pairs: { pairingId: string; members: { userId: string; rsn: string }[] }[]; // oldest signup first
  teams: { teamId: string; name: string; captainRsn: string }[];
}

// POST .../admin/cut-review/score: how many players an admin-edited change list would leave cut, for the Cut
// review modal's live "This plan leaves N players cut" count.
export interface ScoreCutReviewRequest {
  changes: CutChange[];
}
export type ScoreCutReviewResponse = CutReviewScore;

// POST .../admin/cut-review/apply: applies the (possibly edited) plan in one transaction through the existing
// pairing and Captain/Team operations, and records that a review was applied for the roster as it now stands.
export interface ApplyCutReviewRequest {
  changes: AppliedCutChange[];
}
export interface ApplyCutReviewResponse {
  cutPlayers: number;
}

// A team's private scouting note on a signup. Shared by captain and
// co-captain, never shown to other teams.
export interface PickRating {
  stars: number; // 0-MAX_RATING_STARS; 0 means note-only
  note: string;
}
export const MAX_RATING_STARS = 3;

// What the team on the clock may still draft: a team that has its share of pairs (or singles) can't take another, and
// in a duo Bingo it can't take a single while there's still a pair it may take (pairsFirst says that is why singles
// are closed). Both true with no cuts in a solo Bingo.
export interface DraftTakes {
  pairs: boolean;
  singles: boolean;
  pairsFirst: boolean;
}

export const PAIRS_FIRST_MESSAGE = "Pairs are drafted first: singles open once every pair is taken.";

export interface DraftState {
  teams: DraftTeam[]; // sorted by draftOrder once pick order is set
  picks: DraftPick[]; // a pair shares one pickNumber across two rows
  pool: DraftUnit[];
  draftStarted: boolean;
  orderReady: boolean; // ≥2 teams with a dense draftOrder 1..N
  // ISO timestamp until which picks are blocked after a shuffle. Null if unlocked.
  orderLockedUntil: string | null;
  currentPick: { pickNumber: number; round: number; teamId: string; takes: DraftTakes } | null;
  // What every team drafts; null with no cuts or fewer than two teams.
  shares: DraftShares | null;
  // Signups cut from the draft, once signups have closed. They are not in `pool`.
  cutCount: number;
  ratings: Record<string, PickRating>; // by signupId; empty unless the viewer leads a team
  tectonicUnavailable: boolean; // the clan API lookup failed, so every tectonicProfile is null
}

// ---------------------------------------------------------------------------
// Stats & timeline
// ---------------------------------------------------------------------------

export interface PointsOverTimePoint {
  at: string;
  teamId: string;
  source: "node" | "adjustment";
  label: string;
  delta: number;
  cumulativePoints: number;
}

export type TimelineEventType = "points_earned" | "line_completed" | "point_adjustment" | "first_completion" | "stage_changed";

export interface TimelineEvent {
  at: string;
  type: TimelineEventType;
  teamId: string | null;
  /** What happened, without the team or the points: "ZULRAH — Page 1", "Row 2 line bonus", a mod's reason. */
  what: string;
  /** Points it moved; null for first completions and stage changes. */
  points: number | null;
}

export interface ContributionClaim {
  submissionId: string;
  label: string;
  /** How much of it counted: a SUM's last claim only counts for what was still needed. */
  quantity: number;
}

// One award a player has a Points share of (CONTEXT.md).
export interface ContributionAward {
  nodeId: string;
  kind: "task" | "tile" | "line";
  label: string;
  awardPoints: number;
  points: number;
  fraction: number;
  /** When the award was earned (ISO): its Points share is credited then. */
  at: string;
  claims: ContributionClaim[];
  /** Line bonuses: the tiles of the line this player had a share of. */
  viaTiles?: string[];
}

/** A MinimalUser plus only what avatarUrl (client/src/core/ui/user.ts) needs to show their Discord avatar. */
export type AvatarUser = MinimalUser & Pick<User, "discordId" | "discordAvatar" | "discordGuildAvatar">;

export interface ContributionCount {
  userId: string;
  /** Carries the avatar fields so the Titles section can show each holder's Discord avatar. */
  user: AvatarUser;
  teamId: string;
  approvedSubmissions: number;
  /** Unrounded; shown to two decimal places. */
  pointsShare: number;
  /** Total drop value (CONTEXT.md): Drop values of this player's approved claims. */
  gpGained: number;
  awards: ContributionAward[];
  /** Null when not recorded (a Historical Bingo, no usable Wise Old Man snapshots). */
  effort: PlayerEffort | null;
}

/** A Player's Effort in one Bingo (CONTEXT.md "Effort"). Null on a ContributionCount when not recorded. */
export interface PlayerEffort {
  /** EHB at open Parts' bosses, all Tiles. */
  hours: number;
  /** hours / their Team's total Effort, 0-100. Null when the Team's total is 0. */
  share: number | null;
  /** Hours on Parts their Team never completed (the Title's measure). */
  uncompletedHours: number;
  /** Per Tile, largest first; only Tiles with hours > 0. */
  byTile: { tileId: string; hours: number }[];
  /** The latest snapshot the hours run up to (ISO). */
  asOf: string;
}

export interface TeamGpGained {
  teamId: string;
  gpGained: number;
}

/** An approved claim with a Drop value. */
export interface GpDrop {
  claimId: string;
  submissionId: string;
  teamId: string;
  user: MinimalUser;
  itemName: string;
  quantity: number;
  gpValue: number;
  at: string;
  /** The claimed Task's Valued as, when it has one: why an ordinary item has this value. */
  valuedAs: ValuedAs | null;
}

export interface TileHeatmapCell {
  tileId: string;
  teamId: string;
  completedTasks: number;
  totalTasks: number;
  /** Each Part of the Tile, in board order: done, started (some approved progress under it), or not yet. */
  parts: TileProgress[];
  /** The Tile itself (its tile bonus): done, or started once any Part has progress. */
  tile: TileProgress;
  /** A line through the Tile: done, or started once any Tile on a line through it is done. */
  line: TileProgress;
}

export type TileProgress = "none" | "started" | "done";

export interface StatsResponse {
  pointsOverTime: PointsOverTimePoint[];
  timeline: TimelineEvent[];
  contributions: ContributionCount[];
  heatmap: TileHeatmapCell[];
  /** Highest first. */
  teamGpGained: TeamGpGained[];
  /** Every approved claim with a Drop value, most valuable first. */
  drops: GpDrop[];
  /** What Titles (titles.ts) are picked from: one entry per Player, filtered like contributions. */
  titleFacts: PlayerTitleFacts[];
  /** When the Bingo started and moved to Finished (null until it does), for On Fire's window. */
  titleContext: { liveAt: string | null; endedAt: string | null };
  /** The Site admin's Title settings: which Titles are on and their minimums, for picking holders. */
  titleSettings: TitleSettings;
  /** The last time Wise Old Man was read for any Player of the Bingo; null if it hasn't been. */
  womReadAt: string | null;
  /** Each Player's Effort (CONTEXT.md) per Tile, for the Tile completion view; filtered like contributions. */
  tileEffort: { tileId: string; teamId: string; userId: string; hours: number }[];
}

// ---------------------------------------------------------------------------
// OSRS Wiki item search, matching server/src/services/osrsWikiService.ts
// ---------------------------------------------------------------------------

export interface OsrsItemSearchResult {
  name: string;
  iconUrl: string;
  wikiUrl: string;
}

// ---------------------------------------------------------------------------
// Piece values (CONTEXT.md), matching server/src/services/pieceValueService.ts
// ---------------------------------------------------------------------------

export interface PieceValue {
  id: string;
  pieceItemName: string;
  wholeItemName: string;
  /** How many of the whole item the piece is valued from (Dizana's quiver is 4000× Sunfire splinters). Usually 1. */
  wholeQuantity: number;
  divisor: number;
  /** The whole item's Other pieces, subtracted before dividing. */
  otherPieces: { itemName: string; quantity: number }[];
  /** What one piece is worth at today's prices: (quantity × whole − other pieces) ÷ divisor. Null while prices aren't loaded, or when it works out to nothing (an item with no price, or zero or less). */
  unitPrice: number | null;
}

/** An item name on claims that have no Drop value. */
export interface UnvaluedItem {
  itemName: string;
  claimCount: number;
  /** An Admin chose to leave it without a value (a pet, say). */
  dismissed: boolean;
}

// ---------------------------------------------------------------------------
// WebSocket envelope, matching server/src/ws.ts
// ---------------------------------------------------------------------------

// The server holds a burst of one event type for one Bingo and sends it as one (server/src/broadcastCoalescing.ts):
// a payload a client reads must either be merged there or the type sent every time. A teamId, say, is the last held
// event's, which is fine only while no client narrows its refetch by it.
export type BroadcastEvent =
  | { type: "submission_created"; bingoId: string; payload: { teamId: string } }
  | { type: "submission_reviewed"; bingoId: string; payload: { teamId: string; nodeIds: string[] } }
  // Claims of this bingo that had no Drop value got one (the GE price table loaded, or a Piece value was added).
  | { type: "gp_values_updated"; bingoId: string; payload: Record<string, never> }
  | { type: "stage_changed"; bingoId: string; payload: { stage: Stage } }
  // A Moderator published Wrapped (CONTEXT.md), or published it again: readers refetch it.
  | { type: "wrapped_published"; bingoId: string; payload: Record<string, never> }
  | { type: "draft_started"; bingoId: string; payload: Record<string, never> }
  | { type: "draft_order_shuffled"; bingoId: string; payload: { lockedUntil: string; order: { teamId: string; draftOrder: number }[] } }
  | { type: "draft_order_set"; bingoId: string; payload: { order: { teamId: string; draftOrder: number }[] } }
  | { type: "draft_pick"; bingoId: string; payload: { pickNumber: number; teamId: string; userIds: string[] } }
  // An admin took back the latest pick; its players are back in the pool.
  | { type: "draft_pick_undone"; bingoId: string; payload: { pickNumber: number; teamId: string; userIds: string[] } }
  // A team lead starred/noted a signup. Sent only to that Team's leads, the only ones who see its ratings: they
  // refetch draft state; the rating itself stays behind GET /draft's auth.
  | { type: "draft_rating_changed"; bingoId: string; payload: { teamId: string } }
  // Someone on a team raised or lowered a hand for a tile; teammates refetch
  // progress so the board shows who's on what.
  | { type: "tile_interest_changed"; bingoId: string; payload: { teamId: string } }
  // Teammates reacted to (or took reactions off) the team's submissions: each changed submission's reactions now, which
  // pages put straight into the team's list instead of refetching it. Sent only to whoever may see the team's submissions.
  | { type: "submission_reactions_changed"; bingoId: string; payload: { teamId: string; changes: { submissionId: string; reactions: SubmissionReactionGroup[] }[] } }
  // A Team was created, renamed, recoloured or deleted, or its members changed: what shows Teams refetches (not the board).
  | { type: "team_updated"; bingoId: string; payload: { teamId: string } }
  // A duo pairing request was created, answered, cancelled, or dissolved, or a
  // signup changed. Clients refetch their own signup/pairing state and the mod
  // roster. statsRefreshing is a boolean flag only (no CA values) — the
  // unauthenticated socket may carry IDs, not snapshots.
  // statsFailed: with statsRefreshing false, whether that stats lookup failed (the roster's refresh button shows a tick or a cross).
  | { type: "signup_changed"; bingoId: string; payload: { signupId?: string; userId?: string; statsRefreshing?: boolean; statsFailed?: boolean } }
  // An Admin changed the board (a Publish of the Draft board) or the settings, or made a change too broad to name (a
  // Cut review). Coarse on purpose: clients refetch the shell, the board and everything scored from it. An Admin write
  // that changes less sends one of the narrower events instead (server/src/routes/admin.ts).
  | { type: "bingo_changed"; bingoId: string; payload: Record<string, never> }
  // The Draft board changed (CONTEXT.md "Draft board"): an Admin's edit to it, or a Discard. Nobody else sees the draft,
  // so only the Admins' board editor and its "Unpublished changes" bar refetch; the Players' board is untouched.
  | { type: "board_draft_changed"; bingoId: string; payload: Record<string, never> }
  // The Bingo's Moderators or Staff changed (the people themselves hear it as access_changed).
  | { type: "mods_changed"; bingoId: string; payload: Record<string, never> }
  // A signup or Feedback question was added, edited, removed or moved.
  | { type: "questions_changed"; bingoId: string; payload: Record<string, never> }
  // A Superlative category was added, renamed, removed (with its votes) or moved.
  | { type: "superlative_categories_changed"; bingoId: string; payload: Record<string, never> }
  // Wrapped art or its credits changed (CONTEXT.md "Wrapped"): shown in Wrapped even once it's published.
  | { type: "wrapped_art_changed"; bingoId: string; payload: Record<string, never> }
  // A new audit_log row was appended. Ids/visibility only, per the
  // unauthenticated-broadcast rule below — clients invalidate their audit
  // log / team activity queries and refetch under their own auth.
  | { type: "audit_appended"; bingoId: string; payload: { teamId: string | null; visibility: AuditVisibility } }
  // A bug report was filed or its status changed. Site-wide, not bingo-scoped
  // — id only, per the unauthenticated-broadcast rule above. Clients refetch
  // the admin list and their own reports under their own auth.
  | { type: "bug_report_changed"; payload: { id: string } }
  // A player earned (or unlocked, on switching an Achievement back on) an Achievement, or a Big spender popup
  // finished pricing. Id only, per the unauthenticated-broadcast rule above — the client refetches "my
  // Achievements" only when the userId is its own signed-in user.
  | { type: "achievements_changed"; bingoId: string; payload: { userId: string } }
  // A Superlative vote was cast, changed or cleared. Nothing else, not even the Team, per the unauthenticated-broadcast
  // rule above (votes are secret): Admins refetch the turnout, and Players their own Team's ballot counts.
  | { type: "superlative_votes_changed"; bingoId: string; payload: Record<string, never> }
  // These users' roles in the Bingo changed (Moderator, Captain, a Team, a Signup), and with them maybe their Actions:
  // each refetches their own permissions (BingoPermissionsResponse). bingoId null: their Admin flag changed, which
  // counts in every Bingo and on the Site admin pages. IDs only, per the unauthenticated-broadcast rule above.
  | { type: "access_changed"; bingoId: string | null; payload: { userIds: string[] } }
  // A Restriction was applied or lifted: Moderators and Admins refetch the roster that shows them. The restricted user
  // hears it as access_changed. Nothing else, per the unauthenticated-broadcast rule above.
  | { type: "restrictions_changed"; bingoId: string; payload: Record<string, never> }
  // A Player's name in this Bingo changed (an Admin set their Signup on a Borrowed account or back, or an in-game rename
  // was found): everything that names them refetches. The user id only, per the unauthenticated-broadcast rule above.
  | { type: "player_renamed"; bingoId: string; payload: { userId: string } };

/**
 * What a client sends up its socket. `watch`: the Bingos it has data for (its cached shells), sent on every (re)connect
 * and whenever that set changes. From then on it gets only those Bingos' events (and the site-wide ones); a socket that
 * never sends one gets everything. At most MAX_WATCHED_BINGOS ids, or the message is ignored.
 */
export type ClientSocketMessage =
  | { type: "watch"; bingoIds: string[] }
  // Whether this tab is in view, whether its browser allows notifications, and which Bingo's pages it's on: sent on
  // connect and whenever one changes, and again at most once a minute while a Bingo's page is in view. The server
  // picks how a Notification reaches the user by it (CONTEXT.md "Notification"), and records when they last had that
  // Bingo open, for their Catch-up.
  | { type: "presence"; visible: boolean; notifications: "granted" | "denied" | "default" | "unsupported"; bingoId: string | null };

/**
 * What the server sends a socket of its own accord, not a broadcast. `hello`, once on connect: the build it serves, so
 * an open page from an older build offers a reload (or, with forceReload, reloads). Not sent without a build id.
 */
export type ServerSocketMessage = { type: "hello"; buildId: string; forceReload: boolean } | NotificationSocketMessage;
export const MAX_WATCHED_BINGOS = 50;
/**
 * The close code of a socket a dormant server (SITE_DORMANT) turned away, right after its hello: an open socket keeps
 * the machine from stopping, so between Bingos there are none. A page told so doesn't reconnect.
 */
export const SITE_DORMANT_SOCKET_CLOSE = 4423;

export * from "./achievements.ts";
export * from "./audit.ts";
export * from "./auditCondense.ts";
export * from "./bingoExport.ts";
export * from "./boardDraft.ts";
export * from "./discord.ts";
export * from "./effortBosses.ts";
export * from "./exclusivity.ts";
export * from "./historical.ts";
export * from "./historicalBundle.ts";
export * from "./names.ts";
export * from "./notifications.ts";
export * from "./permissions.ts";
export * from "./proof.ts";
export * from "./rewind.ts";
export * from "./superlative.ts";
export * from "./tags.ts";
export * from "./wrapped.ts";
export * from "./signupAnswers.ts";
export * from "./testData.ts";
export * from "./themes.ts";
export * from "./timezone.ts";
export * from "./titles.ts";
export * from "./userSettings.ts";
export * from "./womBosses.ts";
