import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate } from "k6/metrics";

const state = JSON.parse(open(__ENV.BENCHMARK_STATE_FILE));
const baseUrl = __ENV.BASE_URL || state.baseUrl;
const vus = Number(__ENV.BENCHMARK_VUS || 5);
const duration = __ENV.BENCHMARK_DURATION || "30s";
const failures = new Rate("benchmark_check_failures");
const accountReads = new Counter("benchmark_account_balance_reads");
const ledgerReads = new Counter("benchmark_ledger_page_reads");

export const options = {
    vus,
    duration,
    discardResponseBodies: false,
    summaryTrendStats: ["avg", "min", "med", "max", "p(50)", "p(90)", "p(95)", "p(99)"]
};

const authHeaders = { headers: { Authorization: `Bearer ${state.user.token}`, "Content-Type": "application/json" } };

export default function () {
    const accounts = state.accounts.customer;
    const accountId = accounts[(__VU - 1) % accounts.length];
    const balance = http.get(`${baseUrl}/api/accounts/balance/${accountId}`, {
        headers: authHeaders.headers,
        tags: { endpoint: "account_balance" }
    });
    const balanceOk = check(balance, {
        "balance responds 200": response => response.status === 200,
        "balance includes account ID and amount": response => {
            try { const body = response.json(); return body.accountId === accountId && Number.isFinite(body.balance); }
            catch { return false; }
        }
    });
    failures.add(!balanceOk, { endpoint: "account_balance" });
    accountReads.add(1);

    const ledgerUrl = `${baseUrl}/api/accounts/${accountId}/ledger?limit=25`;
    const firstPage = http.get(ledgerUrl, { headers: authHeaders.headers, tags: { endpoint: "ledger_history", page: "first" } });
    const firstOk = check(firstPage, {
        "ledger first page responds 200": response => response.status === 200,
        "ledger first page is bounded": response => {
            try { const body = response.json(); return Array.isArray(body.entries) && body.entries.length <= 25; }
            catch { return false; }
        }
    });
    failures.add(!firstOk, { endpoint: "ledger_history" });
    ledgerReads.add(1, { page: "first" });

    let cursor = null;
    try { cursor = firstPage.json().nextCursor; } catch {}
    if (cursor) {
        const nextPage = http.get(`${ledgerUrl}&before=${encodeURIComponent(cursor)}`, {
            headers: authHeaders.headers,
            tags: { endpoint: "ledger_history", page: "next" }
        });
        const nextOk = check(nextPage, {
            "ledger next page responds 200": response => response.status === 200,
            "ledger next page is bounded": response => {
                try { const body = response.json(); return Array.isArray(body.entries) && body.entries.length <= 25; }
                catch { return false; }
            }
        });
        failures.add(!nextOk, { endpoint: "ledger_history" });
        ledgerReads.add(1, { page: "next" });
    }
    sleep(0.1);
}
