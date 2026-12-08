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

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { ThemeProvider } from "@mui/material/styles";
import { THEME_MODES, createAppTheme } from "./theme";
import { ThemeModeContext } from "./theme-mode";

const STORAGE_KEY = "boa.theme";

/** Storage can throw (Safari private mode, blocked site data): the theme then just isn't remembered. */
const readStoredMode = () => {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === THEME_MODES.MIDNIGHT ? THEME_MODES.MIDNIGHT : THEME_MODES.LIGHT;
  } catch {
    return THEME_MODES.LIGHT;
  }
};

/**
 * Applies the customer's chosen theme to the signed-in app. Signed-out pages (the public
 * site) always use the light theme, whatever was picked last time.
 *
 * @param {object} props
 * @param {boolean} props.enabled Whether the chosen theme applies (the user is signed in).
 * @param {React.ReactNode} props.children
 */
const ThemeModeProvider = ({ enabled, children }) => {
  const [mode, setModeState] = useState(readStoredMode);
  const effectiveMode = enabled ? mode : THEME_MODES.LIGHT;
  const theme = useMemo(() => createAppTheme(effectiveMode), [effectiveMode]);

  // Drives the CSS variables in app-theme.scss (chat bubbles, legacy forms, page background).
  useEffect(() => {
    document.documentElement.dataset.boaTheme = effectiveMode;
  }, [effectiveMode]);

  const value = useMemo(() => ({
    mode,
    setMode: (/** @type {string} */ next) => {
      setModeState(next);
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Applies for this visit; only persistence is lost.
      }
    },
  }), [mode]);

  return (
    <ThemeModeContext.Provider value={value}>
      <ThemeProvider theme={theme}>{children}</ThemeProvider>
    </ThemeModeContext.Provider>
  );
};

ThemeModeProvider.propTypes = {
  enabled: PropTypes.bool.isRequired,
  children: PropTypes.node.isRequired,
};

export default ThemeModeProvider;
