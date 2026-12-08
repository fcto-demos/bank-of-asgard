/**
 * Copyright (c) 2026, Choreo Labs LLC.
 *
 * Choreo Labs LLC licenses this file to you under the Apache License,
 * Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { createTheme } from "@mui/material/styles";

/** The two looks a signed-in customer can pick from the user menu. */
export const THEME_MODES = {
  LIGHT: "light",
  MIDNIGHT: "midnight",
};

export const THEME_LABELS = {
  [THEME_MODES.LIGHT]: "Nordic Light",
  [THEME_MODES.MIDNIGHT]: "Midnight Gold",
};

/**
 * Colours MUI's palette has no slot for (chat bubbles, soft gold) live as CSS variables in
 * assets/css/app-theme.scss, keyed on <html data-boa-theme>. Components read them with
 * `var(--boa-…)` in `sx`, so they follow the theme without a custom palette type.
 */
const PALETTES = {
  [THEME_MODES.LIGHT]: {
    mode: /** @type {"light"} */ ("light"),
    primary: { main: "#8A6424", dark: "#6F4F1B", light: "#B08A47", contrastText: "#FFFFFF" },
    secondary: { main: "#1F1B16", contrastText: "#FFFFFF" },
    background: { default: "#F7F5F0", paper: "#FFFFFF" },
    text: { primary: "#1F1B16", secondary: "#665F55" },
    divider: "#E8E2D6",
    success: { main: "#2E6B31" },
    error: { main: "#A8322B" },
    warning: { main: "#9A5B00" },
  },
  [THEME_MODES.MIDNIGHT]: {
    mode: /** @type {"dark"} */ ("dark"),
    primary: { main: "#D4AE66", dark: "#B8914A", light: "#E3C68E", contrastText: "#14130F" },
    secondary: { main: "#F3EEE4", contrastText: "#14130F" },
    background: { default: "#14130F", paper: "#1E1C18" },
    text: { primary: "#F3EEE4", secondary: "#A79F92" },
    divider: "#2E2A23",
    success: { main: "#8FD18F" },
    error: { main: "#F2A7A2" },
    warning: { main: "#F0C674" },
  },
};

const HEADING_FONT = "Poppins, Inter, system-ui, sans-serif";

/**
 * @param {string} mode One of THEME_MODES.
 */
export const createAppTheme = (mode) =>
  createTheme({
    palette: PALETTES[mode] ?? PALETTES[THEME_MODES.LIGHT],
    shape: { borderRadius: 10 },
    typography: {
      fontFamily: "Inter, system-ui, -apple-system, sans-serif",
      h1: { fontFamily: HEADING_FONT, fontWeight: 600 },
      h2: { fontFamily: HEADING_FONT, fontWeight: 600 },
      h3: { fontFamily: HEADING_FONT, fontWeight: 600 },
      h4: { fontFamily: HEADING_FONT, fontWeight: 600, fontSize: "1.75rem", letterSpacing: "-0.01em" },
      h5: { fontWeight: 600 },
      h6: { fontWeight: 600, fontSize: "1rem" },
      button: { textTransform: "none", fontWeight: 600 },
    },
    components: {
      MuiButton: {
        defaultProps: { disableElevation: true },
        styleOverrides: { root: { borderRadius: 10, minHeight: 40, paddingInline: 16 } },
      },
      // Dark mode tints Paper with a gradient overlay; the palette already sets the surface.
      MuiPaper: { styleOverrides: { root: { backgroundImage: "none" } } },
      MuiChip: { styleOverrides: { root: { fontWeight: 600 } } },
      MuiMenu: { styleOverrides: { paper: { borderRadius: 14 } } },
      MuiDialog: { styleOverrides: { paper: { borderRadius: 16 } } },
      MuiTab: { styleOverrides: { root: { textTransform: "none", fontWeight: 600, minHeight: 44 } } },
    },
  });

/** The card surface every signed-in panel uses. */
export const CARD_SX = {
  bgcolor: "background.paper",
  border: 1,
  borderColor: "divider",
  borderRadius: "16px",
  boxShadow: "var(--boa-shadow)",
};
