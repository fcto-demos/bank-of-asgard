import { Box, Paper, Typography } from "@mui/material";
import PropTypes from "prop-types";
import { CARD_SX } from "../../theme/theme";

/**
 * @param {number} amount
 * @param {string} currency
 */
const money = (amount, currency) =>
  new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);

/** @param {string} isoDate yyyy-mm-dd */
const day = (isoDate) =>
  new Date(`${isoDate}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/**
 * One daily digest: the agent's summary, then the categories as bars, largest first.
 * The summary is rendered as plain text (React escapes it); it is never treated as HTML.
 *
 * @param {{ digest: import("../../api/digest").Digest }} props
 */
const DigestCard = ({ digest }) => {
  const largest = digest.categories.reduce((max, category) => Math.max(max, category.total), 0);
  return (
    <Paper
      elevation={0}
      sx={{ ...CARD_SX, p: 2.5, mb: 2 }}
    >
      <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", mb: 1 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {day(digest.periodStart)} – {day(digest.periodEnd)}
        </Typography>
        <Typography variant="subtitle1" sx={{ fontWeight: 600, color: "primary.main" }}>
          {money(digest.total, digest.currency)}
        </Typography>
      </Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2, whiteSpace: "pre-line" }}>
        {digest.narrative || "Writing your summary…"}
      </Typography>
      {digest.categories.length === 0 ? (
        <Typography variant="body2" color="text.secondary">No spending in this period.</Typography>
      ) : (
        digest.categories.map((category) => (
          <Box key={category.category} sx={{ mb: 1 }}>
            <Box sx={{ display: "flex", justifyContent: "space-between" }}>
              <Typography variant="body2" sx={{ textTransform: "capitalize" }}>
                {category.category}
                <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>
                  {category.count} {category.count === 1 ? "payment" : "payments"}
                </Typography>
              </Typography>
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {money(category.total, digest.currency)}
              </Typography>
            </Box>
            <Box sx={{ height: 6, borderRadius: 3, overflow: "hidden", bgcolor: "var(--boa-gold-soft)", mt: 0.5 }}>
              <Box
                sx={{
                  height: "100%",
                  width: `${largest > 0 ? (category.total / largest) * 100 : 0}%`,
                  bgcolor: "primary.main",
                }}
              />
            </Box>
          </Box>
        ))
      )}
      <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1.5 }}>
        Written {new Date(digest.createdAt).toLocaleString()} by the Daily Digest agent
      </Typography>
    </Paper>
  );
};

DigestCard.propTypes = {
  digest: PropTypes.object.isRequired,
};

export default DigestCard;
