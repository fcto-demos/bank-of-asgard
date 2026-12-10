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

import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import PropTypes from "prop-types";
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutline";
import CloseIcon from "@mui/icons-material/Close";
import QrCode2Icon from "@mui/icons-material/QrCode2";
import SignUpForm from "../components/sign-up/sign-up-form";
import BusinessSignUpForm from "../components/sign-up/business-sign-up-form";
import EverydayBanking from "../assets/images/A_women_laying_on_a_soft_with_a_headset_and_holdin_028d291b-58ee-4de5-8c57-2a84033209ac-D3JAkeLQ.jpg";
import GoGlobal from "../assets/images/A_business_women_in_a_city_walking_portrait_lookin_5e59fd5e-a8dd-43e0-b4ea-5a926d089913-C9naFSuO.jpg";
import GatacaImage from "../assets/images/asgard_wallet_custom_qr.png";
import { ACCOUNT_TYPES, ROUTES, SITE_SECTIONS, URL_QUERY_PARAMS } from "../constants/app-constants";
import { isFeatureEnabled } from "../util/environment-util";
import { FEATURE_MAP } from "../constants/feature-constants";
import { CARD_SX } from "../theme/theme";

/** What each kind of account offers, shown on the chooser card and beside the form. */
const ACCOUNT_OFFERS = {
  [ACCOUNT_TYPES.PERSONAL]: {
    label: "Personal",
    image: EverydayBanking,
    imagePosition: "center 35%",
    chooserTitle: "Personal banking",
    chooserText: "Everyday banking for you: an account, the Live+ card and Saga, your AI banking assistant.",
    action: "Open a personal account",
    title: "Open your account",
    intro: "Smart and safe banking, from your sofa or anywhere in the world.",
    points: [
      "Takes about two minutes",
      "Saga answers questions about your spending, savings and branches",
      "Passkeys and step-up verification keep transfers safe",
    ],
  },
  [ACCOUNT_TYPES.BUSINESS]: {
    label: "Business",
    image: GoGlobal,
    imagePosition: "center 25%",
    chooserTitle: "Business banking",
    chooserText: "Join your company's business account and manage its spending with your team.",
    action: "Open a business account",
    title: "Open your business account",
    intro: "Future-focused insights and easier tools to help your business grow.",
    points: [
      "Join the business your bank already set up",
      "Your business administrator assigns your role",
      "Saga summarises the business's spending for you",
    ],
  },
};

const accountLink = (/** @type {string} */ type) =>
  `${ROUTES.REGISTER_ACCOUNT}?${URL_QUERY_PARAMS.ACCOUNT_TYPE}=${type}`;

/** @param {{ points: string[], light?: boolean }} props */
const PointList = ({ points, light = false }) => (
  <Stack component="ul" spacing={1.25} sx={{ listStyle: "none", p: 0, m: 0 }}>
    {points.map((point) => (
      <Box component="li" key={point} sx={{ display: "flex", gap: 1.25, alignItems: "flex-start" }}>
        <CheckCircleOutlineIcon
          fontSize="small"
          sx={{ mt: "2px", color: light ? "primary.light" : "primary.main" }}
        />
        <Typography variant="body2" sx={{ color: light ? "rgba(255,255,255,.9)" : "text.secondary" }}>
          {point}
        </Typography>
      </Box>
    ))}
  </Stack>
);

PointList.propTypes = {
  points: PropTypes.arrayOf(PropTypes.string).isRequired,
  light: PropTypes.bool,
};

/** The first step: pick a personal or a business account. */
const AccountChooser = () => (
  <>
    <Box sx={{ textAlign: "center", maxWidth: 640, mx: "auto", mb: { xs: 4, md: 5 } }}>
      <Typography variant="overline" sx={{ color: "primary.main", fontWeight: 700, letterSpacing: ".12em" }}>
        Open an account
      </Typography>
      <Typography variant="h4" component="h1" sx={{ mt: 0.5, mb: 1.5 }}>
        How would you like to bank with us?
      </Typography>
      <Typography sx={{ color: "text.secondary" }}>
        Choose the account that fits. You can sign in with the same security either way.
      </Typography>
    </Box>
    <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" }, gap: 3 }}>
      {[ACCOUNT_TYPES.PERSONAL, ACCOUNT_TYPES.BUSINESS].map((type) => {
        const offer = ACCOUNT_OFFERS[type];
        return (
          <Paper
            key={type}
            elevation={0}
            sx={{
              ...CARD_SX,
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
              transition: "transform .15s ease, box-shadow .15s ease",
              "&:hover": { transform: "translateY(-2px)", boxShadow: "0 12px 32px rgba(31, 27, 22, .10)" },
            }}
          >
            <Box
              component="img"
              src={offer.image}
              alt=""
              sx={{ width: "100%", height: 220, objectFit: "cover", objectPosition: offer.imagePosition }}
            />
            <Box sx={{ p: 3, display: "flex", flexDirection: "column", gap: 2, flex: 1 }}>
              <Box>
                <Typography variant="h5" component="h2" sx={{ mb: 0.75 }}>{offer.chooserTitle}</Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>{offer.chooserText}</Typography>
              </Box>
              <PointList points={offer.points} />
              <Box sx={{ mt: "auto", pt: 1 }}>
                <Button
                  component={Link}
                  to={accountLink(type)}
                  variant="contained"
                  endIcon={<ArrowForwardIcon />}
                >
                  {offer.action}
                </Button>
              </Box>
            </Box>
          </Paper>
        );
      })}
    </Box>
  </>
);

/**
 * The scan-to-open alternative, when the Odin Wallet feature is on.
 * @param {{ onOpen: () => void }} props
 */
const OdinWalletCard = ({ onOpen }) => (
  <Paper elevation={0} sx={{ ...CARD_SX, p: 3, display: "flex", gap: 2, alignItems: "center", flexWrap: "wrap" }}>
    <Box
      sx={{
        width: 48,
        height: 48,
        borderRadius: "12px",
        display: "grid",
        placeItems: "center",
        bgcolor: "var(--boa-gold-soft)",
        color: "primary.main",
        flexShrink: 0,
      }}
    >
      <QrCode2Icon />
    </Box>
    <Box sx={{ flex: 1, minWidth: 200 }}>
      <Typography variant="h6" component="h2">Open instantly with Odin Wallet</Typography>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        Share your verified identity from your wallet and skip the form.
      </Typography>
    </Box>
    <Button variant="outlined" onClick={onOpen}>Verify with Odin</Button>
  </Paper>
);

OdinWalletCard.propTypes = {
  onOpen: PropTypes.func.isRequired,
};

/**
 * @param {object} props
 * @param {(section: string | null) => void} props.setSiteSection
 */
const RegisterAccountPage = ({ setSiteSection }) => {

  const [ searchParams ] = useSearchParams();
  const [ showModal, setShowModal ] = useState(false);

  const requested = searchParams.get(URL_QUERY_PARAMS.ACCOUNT_TYPE) || "";
  const accountType = requested === ACCOUNT_TYPES.PERSONAL || requested === ACCOUNT_TYPES.BUSINESS ? requested : "";
  const offer = accountType ? ACCOUNT_OFFERS[accountType] : null;
  const showOdinWallet = isFeatureEnabled(FEATURE_MAP.ODIN_WALLET) && accountType === ACCOUNT_TYPES.PERSONAL;

  useEffect(() => {
    if (accountType === ACCOUNT_TYPES.BUSINESS) {
      setSiteSection(SITE_SECTIONS.BUSINESS);
    }
    else if (accountType === ACCOUNT_TYPES.PERSONAL) {
      setSiteSection(SITE_SECTIONS.PERSONAL);
    }
    else {
      setSiteSection(null);
    }
  }, [ accountType ]);

  return (
    <Box sx={{ bgcolor: "background.default", color: "text.primary", minHeight: "70vh" }}>
      <Box sx={{ maxWidth: 1180, mx: "auto", px: { xs: 2, md: 4 }, py: { xs: 4, md: 6 } }}>
        { !offer ? (
          <AccountChooser />
        ) : (
          <>
            <Button
              component={Link}
              to={ROUTES.REGISTER_ACCOUNT}
              startIcon={<ArrowBackIcon />}
              sx={{ mb: 2, ml: -1, color: "text.secondary" }}
            >
              All account types
            </Button>
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", md: "5fr 7fr" },
                gap: 3,
                alignItems: "start",
              }}
            >
              <Paper
                elevation={0}
                sx={{
                  ...CARD_SX,
                  position: { md: "sticky" },
                  top: { md: 24 },
                  overflow: "hidden",
                  minHeight: { xs: 320, md: 560 },
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "flex-end",
                  color: "#fff",
                  backgroundImage: `linear-gradient(180deg, rgba(20,19,15,0) 20%, rgba(20,19,15,.88) 75%), url(${offer.image})`,
                  backgroundSize: "cover",
                  backgroundPosition: offer.imagePosition,
                }}
              >
                <Box sx={{ p: { xs: 3, md: 4 } }}>
                  <Chip
                    label={offer.label}
                    size="small"
                    sx={{ mb: 1.5, bgcolor: "primary.main", color: "primary.contrastText" }}
                  />
                  <Typography variant="h4" component="h1" sx={{ color: "#fff", mb: 1 }}>
                    {offer.title}
                  </Typography>
                  <Typography sx={{ color: "rgba(255,255,255,.85)", mb: 2.5 }}>
                    {offer.intro}
                  </Typography>
                  <PointList points={offer.points} light />
                </Box>
              </Paper>

              <Stack spacing={3}>
                { accountType === ACCOUNT_TYPES.PERSONAL
                  ? <SignUpForm accountType={ accountType } />
                  : <BusinessSignUpForm accountType={ accountType } />
                }
                { showOdinWallet && <OdinWalletCard onOpen={ () => setShowModal(true) } /> }
              </Stack>
            </Box>
          </>
        )}
      </Box>

      <Dialog open={ showModal } onClose={ () => setShowModal(false) } maxWidth="xs" fullWidth>
        <DialogTitle sx={{ pr: 6 }}>
          Verify with Odin Wallet
          <IconButton
            aria-label="Close"
            onClick={ () => setShowModal(false) }
            sx={{ position: "absolute", right: 12, top: 12 }}
          >
            <CloseIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent>
          <Box component="img" src={ GatacaImage } alt="Odin Wallet QR code" sx={{ width: "100%", display: "block" }} />
          <Typography variant="body2" sx={{ color: "text.secondary", mt: 2 }}>
            Scan the QR code with your Odin Wallet so we can verify your identity.
          </Typography>
        </DialogContent>
      </Dialog>
    </Box>
  );
}

RegisterAccountPage.propTypes = {
  setSiteSection: PropTypes.func.isRequired,
};

export default RegisterAccountPage;
