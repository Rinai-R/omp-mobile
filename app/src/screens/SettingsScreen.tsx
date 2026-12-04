import formLicense from "../../vendor/omp-form/license.json";
import { memo, type ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Alert, Linking, Text, View } from "react-native";
import Reanimated, { type SharedValue } from "react-native-reanimated";
import { Spinner } from "../components/brand";
import { BackGlyph, CheckGlyph } from "../components/icons";
import { LargeTitle, PageBar, usePageScroll, usePageTop } from "../components/LargeTitle";
import { GlassTarget } from "../../modules/omp-glass/src";
import { TAB_BAR_HEIGHT } from "../components/TabBar";
import { Button, Group, IconButton, Row, SectionHeader } from "../components/ui";
import { Segmented, Toggle } from "../components/controls";
import { useLanguage } from "../i18n/native.ts";
import { t, type LanguagePreference } from "../i18n/index.ts";
import { RELEASES_PAGE } from "../releases";
import type { AppearancePreference } from "../storage";
import { MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";

/**
 * Background notifications as the phone allows them: on, off, refused by the
 * system (permission or the app's switch), or not available (iOS).
 */
export type NotificationState = "on" | "off" | "denied" | "unsupported";

/** Whether the live activity is promoted to an Android 16 Live Update: allowed, not yet allowed, or an older Android. */
export type LiveState = "on" | "off" | "unsupported";

interface Props {
  notifications: NotificationState;
  language: LanguagePreference;
  onLanguage: (language: LanguagePreference) => void;
  appearance: AppearancePreference;
  onAppearance: (appearance: AppearancePreference) => void;
  /** Android may stop the background connection to save battery. */
  batteryRestricted: boolean;
  onToggleNotifications: (on: boolean) => void;
  onOpenNotificationSettings: () => void;
  onFixBattery: () => void;
  live: LiveState;
  onAllowLive: () => void;
  /** Back to the computers screen: only before any computer is paired, when there is no tab bar. */
  onBack?: () => void;
  version: string;
  apkUpdate: { label: string; busy: boolean; waiting: boolean; action?: () => void };
  /** Where this page reports how much of it runs on under the tab bar; only as a tab. */
  under?: SharedValue<number>;
}

/** Each language under its own name, the same in every language. */
const LANGUAGE_NAMES = { en: "English", "zh-CN": "中文" } as const;
const LANGUAGE_CHOICES: readonly LanguagePreference[] = ["system", "zh-CN", "en"];
const APPEARANCE_CHOICES: readonly AppearancePreference[] = ["system", "dark", "light"];

function SettingsScreenImpl({
  notifications,
  language,
  onLanguage,
  appearance,
  onAppearance,
  batteryRestricted,
  onToggleNotifications,
  onOpenNotificationSettings,
  onFixBattery,
  live,
  onAllowLive,
  onBack,
  version,
  apkUpdate,
  under,
}: Props): ReactNode {
  // Memoized on its props: the language is read through t(), so subscribe to it here.
  useLanguage();
  const styles = useStyles(createStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const page = usePageScroll(under);
  const top = usePageTop();
  const showBattery = notifications === "on" && batteryRestricted;
  return (
    <View style={styles.root}>
      <GlassTarget ref={page.target} style={styles.page}>
      <Reanimated.ScrollView
        {...page.props}
        contentContainerStyle={[styles.content, { paddingTop: top, paddingBottom: (onBack === undefined ? TAB_BAR_HEIGHT : 0) + 24 + insets.bottom }]}
      >
        <View style={styles.bleed}>
          <LargeTitle y={page.y} title={t("settings.title")} />
        </View>
        <Group>
          <Row
            title={t("settings.notifications.title")}
            detail={notifications === "unsupported" ? t("settings.notifications.unsupported") : undefined}
            last={notifications !== "denied" && !showBattery}
            trailing={
              <Toggle
                value={notifications === "on"}
                disabled={notifications === "unsupported"}
                onChange={onToggleNotifications}
                label={t("settings.notifications.a11y")}
              />
            }
          />
          {notifications === "denied" ? (
            <View style={styles.action}>
              <Button label={t("settings.notifications.openSystem")} kind="plain" onPress={onOpenNotificationSettings} />
            </View>
          ) : null}
          {showBattery ? (
            <>
              <Row title={t("settings.battery.title")} last />
              <View style={styles.action}>
                <Button label={t("settings.battery.fix")} kind="plain" onPress={onFixBattery} />
              </View>
            </>
          ) : null}
        </Group>

        {notifications === "on" ? (
          <>
            <View style={styles.gap} />
            <Group>
              <Row
                title={t("settings.live.title")}
                detail={live === "on" ? t("settings.live.on") : live === "off" ? t("settings.live.off") : t("settings.live.unsupported")}
                last={live !== "off"}
                trailing={live === "on" ? <CheckGlyph size={16} color={colors.fg} /> : undefined}
              />
              {live === "off" ? (
                <View style={styles.action}>
                  <Button label={t("settings.live.allow")} kind="plain" onPress={onAllowLive} />
                </View>
              ) : null}
            </Group>
          </>
        ) : null}

        <SectionHeader title={t("settings.appearance.section")} />
        {/* Three looks, one choice: a segmented control. */}
        <Segmented options={APPEARANCE_CHOICES.map((choice) => ({ key: choice, label: t(`settings.appearance.${choice}`) }))} value={appearance} onChange={onAppearance} />

        <SectionHeader title={t("settings.language.section")} />
        <Group>
          {LANGUAGE_CHOICES.map((choice, index) => (
            <Row
              key={choice}
              title={choice === "system" ? t("settings.language.system") : LANGUAGE_NAMES[choice]}
              trailing={choice === language ? <CheckGlyph size={18} color={colors.fg} /> : undefined}
              chevron={false}
              selected={choice === language}
              last={index === LANGUAGE_CHOICES.length - 1}
              onPress={() => onLanguage(choice)}
            />
          ))}
        </Group>

        <View style={styles.gap} />
        <Group>
          <Row title={t("approval.licenses")} onPress={() => Alert.alert("oh-my-pi · MIT", formLicense.text)} last={false} />
          <Row title={t("settings.about.app")} trailing={<Text style={styles.version}>{version}</Text>} last={false} />
          {apkUpdate.action !== undefined ? (
            <Row
              title={apkUpdate.label}
              trailing={
                apkUpdate.busy ? (
                  <Spinner size={12} color={colors.fgFaint} />
                ) : apkUpdate.waiting ? (
                  <View style={styles.updateBadge} />
                ) : undefined
              }
              chevron={apkUpdate.waiting}
              onPress={apkUpdate.busy && !apkUpdate.waiting ? undefined : apkUpdate.action}
            />
          ) : null}
          <Row
            title={t("settings.updates.releases")}
            onPress={() => {
              void Linking.openURL(RELEASES_PAGE).catch(() => Alert.alert(t("settings.updates.openFailed")));
            }}
            last
          />
        </Group>
      </Reanimated.ScrollView>
      </GlassTarget>
      <PageBar
        y={page.y}
        target={page.target}
        title={t("settings.title")}
        left={
          onBack !== undefined ? (
            <IconButton onPress={onBack} label={t("common.back")}>
              <BackGlyph size={24} color={colors.fg} />
            </IconButton>
          ) : undefined
        }
      />
    </View>
  );
}

function createStyles(c: Palette) {
  return {
    root: { flex: 1, backgroundColor: c.bg },
    page: { flex: 1 },
    content: { width: "100%", maxWidth: 600, alignSelf: "center", paddingHorizontal: 16 },
    action: { paddingHorizontal: 12, paddingBottom: 12 },
    gap: { height: 24 },
    // A newer release waits: the brand's cyan, the size of an unread dot.
    updateBadge: { width: 8, height: 8, borderRadius: 4, backgroundColor: c.accentB },
    // The large title keeps the home's 20 px inset inside this 16 px-padded list.
    bleed: { marginHorizontal: -16 },
    version: { fontFamily: MONO, fontSize: 12, lineHeight: 16, color: c.fgFaint },
  } as const;
}

/** A tab page: rendered again only when its own props change, not on every switch of tab. */
export const SettingsScreen = memo(SettingsScreenImpl);
