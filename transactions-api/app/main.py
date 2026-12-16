import logging
import os
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from typing import Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query, Security
from fastapi.middleware.cors import CORSMiddleware

from app.dependencies import validate_token, validate_dpop_token, require_agent_binding, TokenData
from app.schemas import (
    CategorySpend,
    ProvisionRequest,
    SpendingSummaryResponse,
    Transaction,
    TransactionListResponse,
)
from app.data import account_balances, transaction_store, generate_sample_transactions

load_dotenv()

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# validate_token always checks the token's issuer against JWT_ISSUER: without it, a token from
# any issuer whose key happens to be in the JWKS would be accepted. Refuse to start instead.
if not os.getenv("JWT_ISSUER"):
    raise RuntimeError(
        "JWT_ISSUER is not set: set it in transactions-api/.env to the identity provider's issuer "
        "(the `iss` of its tokens, e.g. https://idp.example.com/oauth2/token)"
    )

app = FastAPI(
    title="Bank of Asgard — Transactions API",
    version="1.0.0",
    description="Secure transactions API protected by Asgardeo JWT validation.",
)

cors_origins = os.getenv("CORS_ORIGINS", "http://localhost:5173,http://localhost:3002").split(",")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Not at "/": crawlers and scanners probe the root of every host, and the API has nothing
# for them there. Requests to "/" get a plain 404.
@app.get("/info")
async def info():
    return {"message": "Bank of Asgard Transactions API", "version": "1.0.0"}


@app.get("/health")
async def health():
    return {"status": "healthy", "timestamp": datetime.now().isoformat()}


@app.get("/transactions", response_model=TransactionListResponse)
async def get_transactions(
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    type: Optional[str] = None,
    limit: int = 50,
    token_data: TokenData = Security(validate_token, scopes=["read_transactions"]),
):
    """
    Return the authenticated user's transactions.

    Identity comes entirely from the OBO token's `sub` claim — the user
    can only ever retrieve their own data. No user_id path parameter is needed.

    If the agent acts on behalf of a user (OBO token), `token_data.sub` is the
    user's identity and `token_data.act.sub` is the agent's client ID.
    """
    user_sub = token_data.sub

    if token_data.act and token_data.act.sub:
        logger.info(
            f"[OBO] Agent '{token_data.act.sub}' fetching transactions for user '{user_sub}'"
        )
    else:
        logger.info(f"[Direct] User '{user_sub}' fetching own transactions")

    txns = transaction_store.get(user_sub, [])

    # Apply optional filters
    if start_date:
        txns = [t for t in txns if t["date"] >= start_date]
    if end_date:
        txns = [t for t in txns if t["date"] <= end_date]
    if type:
        txns = [t for t in txns if t["type"] == type]

    txns = txns[:limit]

    return TransactionListResponse(
        transactions=[Transaction(**t) for t in txns],
        total=len(txns),
        user_sub=user_sub,
    )


# The Spending Digest agent's identity and OAuth app. /spending/summary only accepts
# tokens delegated to this agent (act.sub) and issued to its app (aud).
DIGEST_AGENT_ID = os.getenv("DIGEST_AGENT_ID")
DIGEST_AGENT_APP_ID = os.getenv("DIGEST_AGENT_APP_ID")


@app.get("/spending/summary", response_model=SpendingSummaryResponse)
async def get_spending_summary(
    days: int = Query(7, ge=1, le=31),
    # DPoP only: the digest agent's tokens are bound to its key, so a copied token is useless.
    token_data: TokenData = Security(validate_dpop_token, scopes=["read_spending_summary"]),
):
    """
    Spending (debits) over the last `days` days, totalled by category.

    Built for the autonomous Spending Digest agent, which calls it daily with a
    refreshed OBO token (sub = user, act.sub = digest agent). It returns aggregates
    only, so the long-lived delegation never exposes raw transactions, merchants or
    balances. The token must carry `read_spending_summary` AND be bound to the digest
    agent (act.sub + aud), so the scope is useless to any other agent or app.
    """
    require_agent_binding(token_data, DIGEST_AGENT_ID, DIGEST_AGENT_APP_ID)
    user_sub = token_data.sub
    if not user_sub:  # validate_token already rejects this; narrows the type
        raise HTTPException(status_code=401, detail="Missing 'sub' claim in token")
    logger.info(f"[OBO] Agent '{token_data.act.sub}' reading {days}-day spending summary for user '{user_sub}'")

    end = datetime.now().date()
    start = end - timedelta(days=days - 1)
    start_s, end_s = start.isoformat(), end.isoformat()

    totals: dict[str, float] = defaultdict(float)
    counts: Counter[str] = Counter()
    currency = "USD"
    for t in transaction_store.get(user_sub, []):
        if t["type"] != "debit" or t.get("status") == "failed":
            continue
        if not (start_s <= t["date"] <= end_s):
            continue
        totals[t["category"]] += abs(t["amount"])
        counts[t["category"]] += 1
        currency = t.get("currency", currency)

    categories = sorted(
        (CategorySpend(category=c, total=round(v, 2), count=counts[c]) for c, v in totals.items()),
        key=lambda c: c.total,
        reverse=True,
    )
    return SpendingSummaryResponse(
        period_start=start_s,
        period_end=end_s,
        days=days,
        currency=currency,
        total=round(sum(totals.values()), 2),
        transaction_count=sum(counts.values()),
        categories=categories,
    )


@app.post("/admin/provision")
async def provision_transactions(
    req: ProvisionRequest,
    token_data: TokenData = Security(validate_token, scopes=["admin_provision"]),
):
    """
    Seed the in-memory store with realistic demo transactions for a given user_sub.

    Protected by AGENT_TOKEN (client credentials grant) with scope admin_provision.
    This endpoint is for demo setup — not user-facing.
    """
    logger.info(
        f"Provisioning {req.num_transactions} transactions "
        f"for user_sub='{req.user_sub}' (days_back={req.days_back})"
    )

    txns = generate_sample_transactions(
        user_sub=req.user_sub,
        num=req.num_transactions,
        days_back=req.days_back,
        subscription_months=req.subscription_months,
    )
    transaction_store[req.user_sub] = txns

    return {
        "status": "ok",
        "provisioned": len(txns),
        "user_sub": req.user_sub,
    }


@app.get("/admin/transactions")
async def admin_get_transactions(
    user_sub: str,
    limit: int = Query(5, ge=1, le=500),
    token_data: TokenData = Security(validate_token, scopes=["admin_provision"]),
):
    """Return a summary of transactions for a given user_sub.

    Protected by admin_provision scope (same as provisioning).
    Used by the dashboard for its recent transactions and its account and card balances.
    """
    txns = transaction_store.get(user_sub, [])
    month_counts = dict(
        sorted(Counter(t["date"][:7] for t in txns).items(), reverse=True)
    )
    balance, card_balance = account_balances(txns)
    return {
        "user_sub": user_sub,
        "total": len(txns),
        "recent": [Transaction(**t) for t in txns[:limit]],
        "monthly_counts": month_counts,
        "balance": balance,
        "card_balance": card_balance,
    }
