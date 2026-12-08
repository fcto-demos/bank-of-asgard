from pydantic import BaseModel
from typing import List, Optional


class Transaction(BaseModel):
    id: str
    date: str
    amount: float
    currency: str
    type: str           # "debit" | "credit" | "transfer"
    category: str
    merchant: str
    description: str
    balance_after: float
    reference: str
    status: str         # "completed" | "pending" | "failed"
    payment_method: str = "account"  # "card" (Live+ credit card) | "account"


class TransactionListResponse(BaseModel):
    transactions: List[Transaction]
    total: int
    user_sub: str


class ProvisionRequest(BaseModel):
    user_sub: str
    num_transactions: Optional[int] = 40
    days_back: Optional[int] = 90
    subscription_months: Optional[int] = 12


class CategorySpend(BaseModel):
    category: str
    total: float
    count: int


class SpendingSummaryResponse(BaseModel):
    """Aggregates only: no transaction ids, merchants, descriptions or balances."""
    period_start: str
    period_end: str
    days: int
    currency: str
    total: float
    transaction_count: int
    categories: List[CategorySpend]
