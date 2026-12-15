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

import { useState } from "react";
import PropTypes from "prop-types";
import { useAsgardeo } from "@asgardeo/react";
import { Box, FormControlLabel, Switch, Typography } from "@mui/material";
import LockIcon from "@mui/icons-material/Lock";
import LockOpenOutlinedIcon from "@mui/icons-material/LockOpenOutlined";
import ChatComponent from "../transactions/ChatComponent";
import ResizableChatColumn from "../transactions/ResizableChatColumn";

// 128 random bits from the browser's CSPRNG (getRandomValues also works outside secure contexts,
// unlike randomUUID).
const newSessionId = () =>
  "session_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The assistant chat with its Managed / Unmanaged switch (the AI Gateway's guardrails on or
 * off), as every page shows it. It starts Managed (guardrails on) for a signed-in user, Unmanaged otherwise. Flipping it starts a new session,
 * so the agent reconnects with the new `secured` setting.
 *
 * @param {object} props
 * @param {string} [props.title]
 * @param {string} [props.subtitle]
 * @param {string} [props.placeholder]
 * @param {string[]} [props.suggestions]
 * @param {number | string} [props.height]
 * @param {number} [props.defaultWidth] Starting width of the resizable column.
 */
const AssistantPanel = ({ title, subtitle, placeholder, suggestions, height, defaultWidth }) => {
  // Demo default: Managed once signed in, Unmanaged on the public page. Signing in or out
  // resets the switch (and the session) to that default; the user can still flip it.
  const signedIn = !!useAsgardeo().isSignedIn;
  const [defaultFor, setDefaultFor] = useState(signedIn);
  const [secured, setSecured] = useState(signedIn);
  const [sessionId, setSessionId] = useState(newSessionId);
  if (signedIn !== defaultFor) {
    setDefaultFor(signedIn);
    setSecured(signedIn);
    setSessionId(newSessionId());
  }

  const handleSecuredToggle = (/** @type {React.ChangeEvent<HTMLInputElement>} */ e) => {
    setSecured(e.target.checked);
    setSessionId(newSessionId());
  };

  const guardrails = (
    <FormControlLabel
      control={<Switch size="small" checked={secured} onChange={handleSecuredToggle} />}
      label={
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
          {/* A closed padlock when the gateway's guardrails are on, an open one when they're off. */}
          {secured ? (
            <LockIcon sx={{ fontSize: 18, color: "primary.main" }} />
          ) : (
            <LockOpenOutlinedIcon sx={{ fontSize: 18, color: "text.secondary" }} />
          )}
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {secured ? "Managed" : "Unmanaged"}
          </Typography>
        </Box>
      }
      labelPlacement="start"
      sx={{
        m: 0,
        pl: 1.25,
        pr: 0.25,
        gap: 0.5,
        height: 36,
        border: 1,
        borderColor: "divider",
        borderRadius: "10px",
      }}
    />
  );

  return (
    <ResizableChatColumn defaultWidth={defaultWidth}>
      <ChatComponent
        sessionId={sessionId}
        secured={secured}
        title={title}
        subtitle={subtitle}
        placeholder={placeholder}
        suggestions={suggestions}
        height={height}
        headerAction={guardrails}
      />
    </ResizableChatColumn>
  );
};

AssistantPanel.propTypes = {
  title: PropTypes.string,
  subtitle: PropTypes.string,
  placeholder: PropTypes.string,
  suggestions: PropTypes.arrayOf(PropTypes.string),
  height: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  defaultWidth: PropTypes.number,
};

export default AssistantPanel;
