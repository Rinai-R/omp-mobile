import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { t } from "../i18n/index.ts";
import type { WaitingSession } from "../inbox";
import { machineLabel } from "../machines";
import { SANS, useColors, useStyles, type Palette } from "../theme";
import type { Machine, SessionSummary } from "../types";
import { QuestionGlyph } from "./icons";
import { Group, PressableScale, Row, SectionHeader } from "./ui";

const COLLAPSED_ROWS = 2;

export function OtherWaiting({ entries, machines, onOpen }: {
  entries: readonly WaitingSession[];
  machines: readonly Machine[];
  onOpen: (machine: Machine, session: SessionSummary) => void;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const colors = useColors();
  const styles = useStyles(createStyles);
  const rows = expanded ? entries : entries.slice(0, COLLAPSED_ROWS);
  return (
    <View style={styles.wrap}>
      <SectionHeader title={t("home.otherWaiting")} meta={String(entries.length)} />
      <Group>
        {rows.map(({ machine, session }, i) => {
          const name = machineLabel(machine, machines);
          const detail = session.request?.title || session.request?.message;
          const title = session.title || t("common.session");
          return (
            <Row
              key={`${machine.id}\n${session.id}`}
              title={title}
              accessibilityLabel={[title, name, detail].filter(Boolean).join(", ")}
              detail={<Text style={styles.detail} numberOfLines={1}>{detail ? `${name} · ${detail}` : name}</Text>}
              leading={<QuestionGlyph color={colors.warn} size={20} />}
              onPress={() => onOpen(machine, session)}
              last={i === rows.length - 1}
            />
          );
        })}
      </Group>
      {entries.length > COLLAPSED_ROWS ? (
        <PressableScale onPress={() => setExpanded(!expanded)} style={styles.toggle} accessibilityRole="button" accessibilityState={{ expanded }}>
          <Text style={styles.link}>{expanded ? t("home.lessWaiting") : t("home.showWaiting", { count: entries.length })}</Text>
        </PressableScale>
      ) : null}
    </View>
  );
}

function createStyles(c: Palette) {
  return {
    wrap: { marginHorizontal: 16, marginBottom: 12 },
    detail: { fontFamily: SANS, fontSize: 13, lineHeight: 18, color: c.fgMuted },
    toggle: { minHeight: 44, alignItems: "center", justifyContent: "center" },
    link: { fontFamily: SANS, fontSize: 14, color: c.accentV },
  } as const;
}
