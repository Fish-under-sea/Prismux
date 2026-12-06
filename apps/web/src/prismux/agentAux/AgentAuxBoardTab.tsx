import { ArrowDownIcon, SearchIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import {
  formatAuxBoardMemberHandle,
  formatAuxBoardStatusTag,
  formatAuxNewPostsFloat,
  formatAuxShowEarlier,
  getAuxStrings,
  localizeAuxBoardPlainText,
} from "./agentAux.i18n";
import {
  formatAuxClockTime,
  type AgentAuxBoardMessage,
  type AgentAuxMember,
  type AgentAuxViewModel,
} from "./agentAux.logic";
import { AgentAuxMarkdown } from "./AgentAuxMarkdown";
import { AgentMemberAvatar } from "./SwarmBeeSprite";
import { AUX_SCROLL_TOP_FADE_THRESHOLD_PX } from "./useAuxScrollTopFade";

export interface AgentAuxBoardTabProps {
  readonly model: AgentAuxViewModel;
  readonly senderFilter: string;
  readonly onChangeSenderFilter: (sender: string) => void;
  readonly flashSeq: number | null;
  readonly onJumpSeq: (seq: number) => void;
  readonly onClearFlash: () => void;
  readonly scrollContainerRef?: React.RefObject<HTMLDivElement | null> | undefined;
}

const BOARD_INITIAL_WINDOW = 60;
const BOARD_PAGE_STEP = 60;

export const AgentAuxBoardTab = memo(function AgentAuxBoardTab({
  model,
  senderFilter,
  onChangeSenderFilter,
  flashSeq,
  onJumpSeq,
  onClearFlash,
  scrollContainerRef,
}: AgentAuxBoardTabProps) {
  const s = getAuxStrings(model.locale);
  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [recipientFilter, setRecipientFilter] = useState("");
  const [channelFilter, setChannelFilter] = useState("");
  const [hiddenMembers, setHiddenMembers] = useState<ReadonlySet<string>>(() => new Set());
  const [autoFollow, setAutoFollow] = useState(true);
  const [windowSize, setWindowSize] = useState(BOARD_INITIAL_WINDOW);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  const [seenLatestSeq, setSeenLatestSeq] = useState(model.headSeq);

  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledTopRef = useRef(false);
  const lastScrolledUpRef = useRef(false);
  const lastScrollTopPosRef = useRef(0);
  const isJumpingToBottomRef = useRef(false);
  const prevMsgLenRef = useRef(model.messages.length);

  const setFeedScrollNode = (node: HTMLDivElement | null) => {
    feedScrollRef.current = node;
    if (scrollContainerRef) {
      scrollContainerRef.current = node;
    }
  };

  const teamMembers = useMemo(() => model.members.filter((m) => !m.isSystem), [model.members]);
  const memberByName = useMemo(
    () => new Map<string, AgentAuxMember>(teamMembers.map((m) => [m.name, m])),
    [teamMembers],
  );
  const knownNames = useMemo(() => new Set(model.members.map((m) => m.name)), [model.members]);

  const displayMemberHandle = (name: string) =>
    formatAuxBoardMemberHandle(name, model.locale, memberByName.get(name));

  const visibleMessages = useMemo(
    () => model.messages.filter((m) => !m.isControl),
    [model.messages],
  );

  const filteredMessages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return visibleMessages.filter((msg) => {
      if (hiddenMembers.has(msg.agent)) return false;
      if (senderFilter && msg.agent !== senderFilter) return false;
      if (channelFilter) {
        const msgChannel = msg.channel || "main";
        if (msgChannel !== channelFilter) return false;
      }
      if (recipientFilter) {
        if (recipientFilter === "__all__") {
          if (!msg.all) return false;
        } else if (msg.recipient !== recipientFilter && !msg.mentions.includes(recipientFilter)) {
          return false;
        }
      }
      if (q) {
        const seqHit = `#${msg.seq}`.includes(q);
        const localizedAgent = formatAuxBoardMemberHandle(
          msg.agent,
          model.locale,
          memberByName.get(msg.agent),
        );
        const localizedRecipient = msg.recipient
          ? formatAuxBoardMemberHandle(msg.recipient, model.locale, memberByName.get(msg.recipient))
          : "";
        const localizedMentions = msg.mentions
          .map((m) => formatAuxBoardMemberHandle(m, model.locale, memberByName.get(m)))
          .join(" ");
        const localizedText = localizeAuxBoardPlainText(msg.text, model.locale).replace(
          /\[(done|blocked|stall)\]/gi,
          (_full, kind: string) =>
            formatAuxBoardStatusTag(
              kind.toLowerCase() as "done" | "blocked" | "stall",
              model.locale,
            ),
        );
        const hay =
          `${msg.agent} ${localizedAgent} ${msg.recipient ?? ""} ${localizedRecipient} ${msg.mentions.join(" ")} ${localizedMentions} ${msg.text} ${localizedText} ${msg.summary ?? ""}`.toLowerCase();
        if (!seqHit && !hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    visibleMessages,
    hiddenMembers,
    senderFilter,
    recipientFilter,
    channelFilter,
    search,
    memberByName,
    model.locale,
  ]);

  const hasActiveFilters =
    search.trim().length > 0 ||
    senderFilter.length > 0 ||
    recipientFilter.length > 0 ||
    channelFilter.length > 0 ||
    hiddenMembers.size > 0;

  // Ensure flashSeq is always within the rendered window
  const effectiveWindow = useMemo(() => {
    if (flashSeq === null) return windowSize;
    const idx = filteredMessages.findIndex((m) => m.seq === flashSeq);
    if (idx < 0) return windowSize;
    const needed = filteredMessages.length - idx + 5;
    return Math.max(windowSize, needed);
  }, [flashSeq, filteredMessages, windowSize]);

  const hiddenEarlierCount = Math.max(0, filteredMessages.length - effectiveWindow);
  const displayedMessages = useMemo(
    () => (hiddenEarlierCount > 0 ? filteredMessages.slice(hiddenEarlierCount) : filteredMessages),
    [filteredMessages, hiddenEarlierCount],
  );

  const firstUnreadSeq = useMemo(() => {
    if (model.unreadSeqBoundary === null) return null;
    const found = displayedMessages.find((m) => m.isUnread);
    return found?.seq ?? null;
  }, [displayedMessages, model.unreadSeqBoundary]);

  const unreadNewWhileScrolled = useMemo(() => {
    if (!scrolledUp) return 0;
    return visibleMessages.filter((m) => m.seq > seenLatestSeq).length;
  }, [scrolledUp, visibleMessages, seenLatestSeq]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to passive board scroll position to toggle jump-to-latest pill and top fade mask
  useEffect(() => {
    const el = feedScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const currentTop = el.scrollTop;
      const nextTop = currentTop > AUX_SCROLL_TOP_FADE_THRESHOLD_PX;
      if (nextTop !== lastScrolledTopRef.current) {
        lastScrolledTopRef.current = nextTop;
        setScrolledFromTop(nextTop);
      }
      const dist = el.scrollHeight - currentTop - el.clientHeight;
      if (isJumpingToBottomRef.current) {
        if (dist <= 8 || currentTop < lastScrollTopPosRef.current - 2) {
          isJumpingToBottomRef.current = false;
        }
      }
      lastScrollTopPosRef.current = currentTop;

      const isUp = isJumpingToBottomRef.current ? false : dist > 72;
      if (isUp !== lastScrolledUpRef.current) {
        lastScrolledUpRef.current = isUp;
        setScrolledUp(isUp);
      }
      if (!isUp) {
        setSeenLatestSeq((prev) => (prev === model.headSeq ? prev : model.headSeq));
      }
    };
    const syncTopFade = () => {
      const nextTop = el.scrollTop > AUX_SCROLL_TOP_FADE_THRESHOLD_PX;
      if (nextTop !== lastScrolledTopRef.current) {
        lastScrolledTopRef.current = nextTop;
        setScrolledFromTop(nextTop);
      }
    };
    syncTopFade();
    el.addEventListener("scroll", onScroll, { passive: true });
    const unobserve = observeResize(el, syncTopFade);
    return () => {
      el.removeEventListener("scroll", onScroll);
      unobserve();
    };
  }, [model.headSeq]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- imperative DOM scroll-to-bottom when auto-following new board messages
  useEffect(() => {
    const grew = model.messages.length > prevMsgLenRef.current;
    prevMsgLenRef.current = model.messages.length;
    if (!grew || !autoFollow || scrolledUp) return;
    const el = feedScrollRef.current;
    if (!el) return;
    const raf = window.requestAnimationFrame(() => {
      isJumpingToBottomRef.current = false;
      el.scrollTop = el.scrollHeight;
      lastScrollTopPosRef.current = el.scrollTop;
      const nextTop = el.scrollTop > AUX_SCROLL_TOP_FADE_THRESHOLD_PX;
      if (nextTop !== lastScrolledTopRef.current) {
        lastScrolledTopRef.current = nextTop;
        setScrolledFromTop(nextTop);
      }
      setSeenLatestSeq(model.headSeq);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [model.messages.length, model.headSeq, autoFollow, scrolledUp]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- imperative scrollIntoView + highlight timeout for jumped #seq message
  useEffect(() => {
    if (flashSeq === null) return;
    const timer = window.setTimeout(() => {
      const container = feedScrollRef.current;
      const target = container?.querySelector<HTMLElement>(`[data-aux-seq="${flashSeq}"]`);
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 30);
    const clearTimer = window.setTimeout(onClearFlash, 1750);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clearTimer);
    };
  }, [flashSeq, onClearFlash]);

  const jumpToBottom = useCallback(() => {
    const el = feedScrollRef.current;
    if (el) {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      lastScrollTopPosRef.current = el.scrollTop;
      isJumpingToBottomRef.current = dist > 8;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
    setAutoFollow(true);
    lastScrolledUpRef.current = false;
    setScrolledUp(false);
    setSeenLatestSeq(model.headSeq);
  }, [model.headSeq]);

  const clearAllFilters = useCallback(() => {
    setSearch("");
    onChangeSenderFilter("");
    setRecipientFilter("");
    setChannelFilter("");
    setHiddenMembers(new Set());
  }, [onChangeSenderFilter]);

  const toggleHiddenMember = useCallback((name: string) => {
    setHiddenMembers((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const renderRecipients = (msg: AgentAuxBoardMessage) => {
    const targets: string[] = [];
    if (msg.recipient && msg.recipient !== msg.agent) targets.push(msg.recipient);
    for (const m of msg.mentions) {
      if (m !== msg.agent && !targets.includes(m)) targets.push(m);
    }
    if (msg.all) {
      targets.push("all");
    }
    if (targets.length === 0) return null;
    const shown = targets.slice(0, 3);
    const extra = targets.length - shown.length;
    return (
      <span className="pmx-aux-msg-to">
        <span aria-hidden="true">→</span>{" "}
        {shown.map((t, idx) => {
          const targetLabel = t === "all" ? s.boardBroadcastAllMention : displayMemberHandle(t);
          return (
            <span key={t}>
              {idx > 0 ? " " : ""}
              {t === "all" ? (
                <span className="pmx-aux-mention pmx-aux-mention--all" data-aux-member-id="all">
                  {targetLabel}
                </span>
              ) : (
                <button
                  type="button"
                  className="pmx-aux-msg-target-btn"
                  data-aux-member-id={t}
                  onClick={() => onChangeSenderFilter(senderFilter === t ? "" : t)}
                >
                  {targetLabel}
                </button>
              )}
            </span>
          );
        })}
        {extra > 0 ? <span className="text-muted-foreground"> +{extra}</span> : null}
      </span>
    );
  };

  return (
    <div className="pmx-aux-board-root" data-aux-section="board">
      {/* Fixed Search, Channels & Collapsible Filters (flex: none, ZERO sticky, ZERO nested backdrop-filter!) */}
      <div className="pmx-aux-toolbar">
        <div className="pmx-aux-search-row">
          <label className="pmx-aux-search">
            <SearchIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={s.boardSearchPlaceholder}
              aria-label={s.boardSearchAria}
            />
            {search ? (
              <button
                type="button"
                className="pmx-aux-search-clear"
                aria-label={s.boardClearFilters}
                onClick={() => setSearch("")}
              >
                <XIcon className="size-3" />
              </button>
            ) : null}
          </label>
          <button
            type="button"
            className={`pmx-aux-icon-btn pmx-aux-filter-toggle${filtersOpen ? " pmx-aux-icon-btn--on" : ""}`}
            aria-expanded={filtersOpen}
            aria-label={s.boardFiltersAria}
            title={s.boardFiltersTitle}
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <SlidersHorizontalIcon className="size-3.5" />
            {hasActiveFilters ? <i className="pmx-aux-filter-dot" aria-hidden="true" /> : null}
          </button>
        </div>

        {/* Channel tabs when swarm has channels */}
        {model.channels.length > 0 ? (
          <div className="pmx-aux-chips" role="group" aria-label={s.boardAllChannels}>
            <button
              type="button"
              className={`pmx-aux-chip${channelFilter === "" ? "" : " pmx-aux-chip--dim"}`}
              onClick={() => setChannelFilter("")}
            >
              {s.boardAllChannels}
            </button>
            <button
              type="button"
              className={`pmx-aux-chip${channelFilter === "main" ? "" : " pmx-aux-chip--dim"}`}
              onClick={() => setChannelFilter(channelFilter === "main" ? "" : "main")}
            >
              {s.boardMainChannel}
            </button>
            {model.channels.map((ch) => (
              <button
                key={ch}
                type="button"
                className={`pmx-aux-chip${channelFilter === ch ? "" : " pmx-aux-chip--dim"}`}
                onClick={() => setChannelFilter(channelFilter === ch ? "" : ch)}
              >
                #{ch}
              </button>
            ))}
          </div>
        ) : null}

        {/* Active sender chip shortcut even when filter drawer is collapsed */}
        {!filtersOpen && (senderFilter || recipientFilter || hiddenMembers.size > 0) ? (
          <div className="pmx-aux-active-filters">
            {senderFilter ? (
              <span className="pmx-aux-active-tag">
                {displayMemberHandle(senderFilter)}
                <button
                  type="button"
                  aria-label={s.boardClearFilters}
                  onClick={() => onChangeSenderFilter("")}
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ) : null}
            {recipientFilter ? (
              <span className="pmx-aux-active-tag">
                →{" "}
                {recipientFilter === "__all__"
                  ? s.boardBroadcastAllMention
                  : displayMemberHandle(recipientFilter)}
                <button
                  type="button"
                  aria-label={s.boardClearFilters}
                  onClick={() => setRecipientFilter("")}
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ) : null}
            <button type="button" className="pmx-aux-link-btn ml-auto" onClick={clearAllFilters}>
              {s.boardClearFilters}
            </button>
          </div>
        ) : null}

        {/* Collapsible filter drawer */}
        {filtersOpen ? (
          <div className="pmx-aux-filters" data-testid="aux-board-filters">
            <div className="pmx-aux-filter-row">
              <Select
                value={senderFilter || "__all_senders__"}
                onValueChange={(next) => {
                  if (typeof next !== "string") return;
                  onChangeSenderFilter(next === "__all_senders__" ? "" : next);
                }}
              >
                <SelectTrigger
                  size="compact"
                  aria-label={s.boardSenderAll}
                  className="w-auto min-w-28"
                >
                  <SelectValue>
                    {senderFilter ? displayMemberHandle(senderFilter) : s.boardSenderAll}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="__all_senders__">{s.boardSenderAll}</SelectItem>
                  {teamMembers.map((m) => (
                    <SelectItem key={m.id} value={m.name}>
                      {displayMemberHandle(m.name)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Select
                value={recipientFilter || "__all_recipients__"}
                onValueChange={(next) => {
                  if (typeof next !== "string") return;
                  setRecipientFilter(next === "__all_recipients__" ? "" : next);
                }}
              >
                <SelectTrigger
                  size="compact"
                  aria-label={s.boardRecipientAll}
                  className="w-auto min-w-28"
                >
                  <SelectValue>
                    {recipientFilter === "__all__"
                      ? s.boardBroadcastAllOption
                      : recipientFilter
                        ? displayMemberHandle(recipientFilter)
                        : s.boardRecipientAll}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="__all_recipients__">{s.boardRecipientAll}</SelectItem>
                  <SelectItem value="__all__">{s.boardBroadcastAllOption}</SelectItem>
                  {teamMembers.map((m) => (
                    <SelectItem key={m.id} value={m.name}>
                      {displayMemberHandle(m.name)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <label className="pmx-aux-switch ml-auto">
                <input
                  type="checkbox"
                  checked={autoFollow}
                  onChange={(e) => setAutoFollow(e.target.checked)}
                />
                <span>{s.boardFollowLabel}</span>
              </label>
            </div>

            {teamMembers.length > 0 ? (
              <div className="pmx-aux-chips">
                {teamMembers.slice(0, 20).map((m) => {
                  const hidden = hiddenMembers.has(m.name);
                  const label = displayMemberHandle(m.name);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={hidden ? "pmx-aux-chip pmx-aux-chip--dim" : "pmx-aux-chip"}
                      aria-pressed={!hidden}
                      data-aux-member-id={m.name}
                      onClick={() => toggleHiddenMember(m.name)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Independent Scrollable Board Feed (physically below `.pmx-aux-toolbar`) */}
      <div
        ref={setFeedScrollNode}
        className="pmx-aux-board-scroll pmx-aux-fade-scroll"
        data-aux-scrolled-top={scrolledFromTop ? "1" : "0"}
      >
        {/* Load Earlier Pagination */}
        {hiddenEarlierCount > 0 ? (
          <button
            type="button"
            className="pmx-aux-earlier-btn"
            onClick={() => setWindowSize((n) => n + BOARD_PAGE_STEP)}
          >
            {formatAuxShowEarlier(hiddenEarlierCount, model.locale)}
          </button>
        ) : null}

        {/* Message Feed */}
        {displayedMessages.length === 0 ? (
          <div className="pmx-aux-empty-inline">
            <p>{hasActiveFilters ? s.boardEmptyFiltered : s.boardEmpty}</p>
            {hasActiveFilters ? (
              <button type="button" className="pmx-aux-btn mt-2" onClick={clearAllFilters}>
                {s.boardClearFilters}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="pmx-aux-feed" data-testid="aux-board-feed">
            {displayedMessages.map((msg) => {
              const sender = memberByName.get(msg.agent);
              const isSwarmBee =
                model.useBees &&
                (sender
                  ? sender.sourceKind !== "acp-delegated"
                  : msg.sourceKind !== "acp-delegated");
              const isAbsorbedAcp =
                model.useBees &&
                (msg.sourceKind === "acp-delegated" || sender?.sourceKind === "acp-delegated");
              const showUnreadDivider = firstUnreadSeq !== null && msg.seq === firstUnreadSeq;
              const clockStr = formatAuxClockTime(msg.ts, msg.time);

              return (
                <div key={`${msg.seq}-${msg.agent}`}>
                  {showUnreadDivider ? (
                    <div className="pmx-aux-unread-divider" data-testid="aux-unread-divider">
                      <span>{s.boardNewDivider}</span>
                    </div>
                  ) : null}
                  <article
                    data-aux-seq={msg.seq}
                    className={[
                      "pmx-aux-msg",
                      !model.useBees ? "pmx-aux-msg--bare" : "",
                      msg.isUnread ? "pmx-aux-msg--unread" : "",
                      msg.isDirectToYou ? "pmx-aux-msg--direct" : "",
                      isAbsorbedAcp ? "pmx-aux-msg--acp" : "",
                      flashSeq === msg.seq ? "pmx-aux-msg--flash" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    <div
                      className={
                        isSwarmBee
                          ? "pmx-aux-msg-avatar pmx-aux-msg-avatar--bee"
                          : "pmx-aux-msg-avatar"
                      }
                    >
                      <AgentMemberAvatar
                        useBees={isSwarmBee}
                        providerBrand={
                          msg.providerBrand ?? sender?.providerBrand ?? model.providerBrand
                        }
                        name={msg.agent}
                        displayName={sender?.displayName ?? msg.agent}
                        status={sender?.status ?? "done"}
                        color={msg.color ?? sender?.color}
                        size="xs"
                        showStatusDot={false}
                        isCoordinator={sender?.isCoordinator ?? msg.agent === "coordinator"}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="pmx-aux-msg-head">
                        <div className="pmx-aux-msg-who">
                          <button
                            type="button"
                            className="pmx-aux-msg-author"
                            data-aux-member-id={msg.agent}
                            onClick={() =>
                              onChangeSenderFilter(senderFilter === msg.agent ? "" : msg.agent)
                            }
                          >
                            {displayMemberHandle(msg.agent)}
                          </button>
                          {isAbsorbedAcp ? (
                            <span className="pmx-aux-acp-badge">{s.acpDelegatedBadge}</span>
                          ) : null}
                          {renderRecipients(msg)}
                          {msg.channel && msg.channel !== "main" ? (
                            <span className="pmx-aux-channel-tag">#{msg.channel}</span>
                          ) : null}
                        </div>
                        <span className="pmx-aux-msg-meta">
                          <button
                            type="button"
                            className="pmx-aux-msg-seq-link"
                            onClick={() => onJumpSeq(msg.seq)}
                          >
                            #{msg.seq}
                          </button>
                          {clockStr ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{clockStr}</span>
                            </>
                          ) : null}
                        </span>
                      </div>

                      <div className="pmx-aux-msg-body">
                        <AgentAuxMarkdown
                          text={msg.text}
                          knownNames={knownNames}
                          maxSeq={model.headSeq || visibleMessages.length}
                          mentions={msg.mentions}
                          all={msg.all}
                          stripLeadingMentions
                          clamp
                          locale={model.locale}
                          onJumpSeq={onJumpSeq}
                          onClickMention={(name) =>
                            onChangeSenderFilter(senderFilter === name ? "" : name)
                          }
                          {...(msg.screenshots ? { screenshots: msg.screenshots } : {})}
                        />
                      </div>
                    </div>
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Jump-to-Latest Pill when scrolled up */}
      {scrolledUp ? (
        <div className="pmx-aux-jump-wrap">
          <button type="button" className="pmx-aux-jump-btn" onClick={jumpToBottom}>
            <ArrowDownIcon className="size-3.5" aria-hidden="true" />
            <span>
              {unreadNewWhileScrolled > 0
                ? formatAuxNewPostsFloat(unreadNewWhileScrolled, model.locale)
                : s.boardJumpLatest}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
});
