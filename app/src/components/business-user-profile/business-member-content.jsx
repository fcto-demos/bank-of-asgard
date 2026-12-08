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

import PropTypes from "prop-types";
import { Box } from "@mui/material";
import AssistantPanel from "../assistant/assistant-panel";
import { DASHBOARD_PROMPTS } from "../assistant/prompts";
import TransactionInfoPanel from "../assistant/transaction-info-panel";

/**
 * What a business member, manager or auditor sees: the assistant and how it handles their data.
 *
 * @param {object} props
 * @param {string} props.role
 */
const BusinessMemberContent = ({ role }) => (
  <Box sx={{ display: "flex", gap: 3, alignItems: "flex-start", flexWrap: "wrap" }}>
    <AssistantPanel
      subtitle={`Business ${role.toLowerCase()} · branches, products and your account`}
      suggestions={DASHBOARD_PROMPTS}
      height={640}
      defaultWidth={760}
    />
    <TransactionInfoPanel />
  </Box>
);

BusinessMemberContent.propTypes = {
  role: PropTypes.string.isRequired
};

export default BusinessMemberContent;
