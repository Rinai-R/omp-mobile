import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { t } from "../i18n/index.ts";
import { requestSubject } from "../homeRows.ts";
import { TOOL_APPROVAL_PREFIX } from "../ompText";
import { age, folderOf } from "../sessionGroups";
import { MONO, SANS, useColors, useStyles, type Palette } from "../theme";
import type { SessionSummary } from "../types";
import { BrandMark, GradientFill, Spinner } from "./brand";
import { PinGlyph } from "./icons";
import { PressableScale } from "./ui";

type Request = NonNullable<SessionSummary["request"]>;
type Answer = { value?: string; confirmed?: boolean };

/**
 * The one-tap "allow" a waiting question offers from the home: approve-this-call
 * for a tool approval, yes for a confirm. Questions that need typing or a
 * choice among several answers return undefined and are answered in the chat.
 */
export function quickAnswer(request: Request): Answer | undefined {
  if (request.method === "confirm") return { confirmed: true };
  if (!isToolApproval(request)) return undefined;
  const options = request.options ?? [];
  const once = options.find((option) => option === "Approve Once" || option === "Approve" || option === "Approve File");
  return once === undefined ? undefined : { value: once };
}

function isToolApproval(request: Request): boolean {
  return request.method === "select" && typeof request.title === "string" && request.title.startsWith(TOOL_APPROVAL_PREFIX);
}

/**
 * A session waiting for the user, as a widget on the home: what
 * asks, the session, the command, and View / Allow. Allow answers in place.
 */
export function ApprovalWidget({
  session,
  pinned,
  onLongPress,
  onView,
  onAnswer,
}: {
  session: SessionSummary & { request: Request };
  pinned: boolean;
  onLongPress: () => void;
  onView: () => void;
  onAnswer: (answer: Answer) => Promise<void>;
}): ReactNode {
  const styles = useStyles(createStyles);
  const c = useColors();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = quickAnswer(session.request);
  const tool = isToolApproval(session.request);
  const subject = requestSubject(session.request);
  const folder = folderOf(session.cwd);
  const when = age(session.updatedAt);
  const kind = tool ? t("home.widget.title") : t("home.widget.question");
  return (
    <View style={styles.widget}>
      <GradientFill colors={[c.widgetA, c.widgetB, c.widgetC]} radius={18} />
      <PressableScale
        onPress={onView}
        onLongPress={onLongPress}
        scale={0.985}
        accessibilityRole="button"
        accessibilityLabel={[kind, session.title, subject, folder, when, pinned ? t("session.pinned") : undefined].filter(Boolean).join(" · ")}
      >
        <View style={styles.head}>
          <View style={styles.appIcon}>
            <BrandMark size={13} />
          </View>
          <Text style={styles.kind} numberOfLines={1}>{kind}</Text>
          {pinned ? <PinGlyph size={13} color={c.fgMuted} /> : null}
          <Text style={styles.folder} numberOfLines={1}>{folder}</Text>
          <Text style={styles.when}>{when}</Text>
        </View>
        <Text style={styles.title} numberOfLines={1}>{session.title}</Text>
        <Text style={styles.subject} numberOfLines={2}>{subject}</Text>
      </PressableScale>
      {error !== null ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.actions}>
        <PressableScale
          onPress={onView}
          style={styles.action}
          accessibilityRole="button"
          accessibilityLabel={t("home.widget.view")}
        >
          <Text style={styles.actionText}>{t("home.widget.view")}</Text>
        </PressableScale>
        {answer !== undefined ? (
          <PressableScale
            disabled={busy}
            onPress={() => {
              setBusy(true);
              setError(null);
              onAnswer(answer)
                .catch((cause: unknown) => setError(t("home.widget.failed", { error: cause instanceof Error ? cause.message : String(cause) })))
                .finally(() => setBusy(false));
            }}
            style={styles.allow}
            accessibilityRole="button"
            accessibilityLabel={t("home.widget.allow")}
          >
            {busy ? <Spinner size={14} color={c.fabFg} /> : <Text style={styles.allowText}>{t("home.widget.allow")}</Text>}
          </PressableScale>
        ) : null}
      </View>
    </View>
  );
}

function createStyles(c: Palette) {
  const action = { flex: 1, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" } as const;
  const strong = c.dark ? "#ffffff" : c.fg;
  return {
    widget: {
      marginHorizontal: 16,
      marginBottom: 8,
      padding: 12,
      borderRadius: 18,
      overflow: "hidden",
      borderWidth: 0.5,
      borderColor: c.dark ? "#ffffff2a" : "#0000000f",
    },
    head: { flexDirection: "row", alignItems: "center", gap: 8 },
    appIcon: { width: 22, height: 22, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: c.dark ? "#000000" : "#ffffff" },
    kind: { flex: 1, fontFamily: SANS, fontSize: 13, lineHeight: 18, fontWeight: "600", color: c.dark ? c.sysYellow : c.fgMuted },
    folder: { maxWidth: "30%", fontFamily: SANS, fontSize: 12, color: c.fgMuted },
    when: { fontFamily: SANS, fontSize: 13, lineHeight: 18, color: c.dark ? "#c7c7cc" : c.fgFaint },
    title: { fontFamily: SANS, fontSize: 16, lineHeight: 21, fontWeight: "600", letterSpacing: -0.3, color: strong, marginTop: 6, marginBottom: 2 },
    subject: { fontFamily: MONO, fontSize: 12.5, lineHeight: 18, color: c.dark ? "#c7c7cc" : c.fgMuted },
    error: { fontFamily: MONO, fontSize: 12, lineHeight: 17, color: c.sysRed, marginTop: 8 },
    actions: { flexDirection: "row", gap: 10, marginTop: 10 },
    action: { ...action, backgroundColor: c.widgetButton },
    actionText: { fontFamily: SANS, fontSize: 15, lineHeight: 20, fontWeight: "600", color: strong },
    allow: { ...action, backgroundColor: c.fab },
    allowText: { fontFamily: SANS, fontSize: 15, lineHeight: 20, fontWeight: "600", color: c.fabFg },
  } as const;
}
