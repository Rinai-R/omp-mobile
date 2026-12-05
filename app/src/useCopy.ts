import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useRef, useState } from "react";

/** Copies `text`; `copied` stays true for a moment after the copy lands. */
export function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(() => {
    void Clipboard.setStringAsync(text)
      .then(() => {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1_200);
      })
      .catch(() => undefined);
  }, [text]);
  return [copied, copy];
}
