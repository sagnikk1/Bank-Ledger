import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate } from "k6/metrics";

const state = JSON.parse(open(__ENV.BENCHMARK_STATE_FILE));
const baseUrl = __ENV.BASE_URL || state.baseUrl;
const vus = Number(__ENV.BENCHMARK_VUS || 5);
const duration = __ENV.BENCHMARK_DURATION || "30s";
const mode = __ENV.BENCHMARK_MODE || "transfer";
const failures = new Rate("benchmark_check_failures");
const transfers = new Counter("benchmark_completed_transfer_responses");
const reversals = new Counter("benchmark_completed_reversal_responses");
const idempotencyReplays = new Counter("benchmark_idempotency_replays");

if (!["transfer", "idempotency", "contended", "reversal"].includes(mode)) throw new Error(`Unknown BENCHMARK_MODE: ${mode}`);

export const options = {
    vus,
    duration,
    discardResponseBodies: false,
    summaryTrendStats: ["avg", "min", "med", "max", "p(50)", "p(90)", "p(95)", "p(99)"]
};

const headers = { Authorization: `Bearer ${state.user.token}`, "Content-Type": "application/json" };

function keyFor(operation) {
    return `${state.idempotencyPrefix}${__ENV.BENCHMARK_EXECUTION_ID || "manual"}:${operation}:${__VU}:${__ITER}`;
}

function transfer(fromAccount, toAccount, key) {
    return http.post(`${baseUrl}/api/transactions`, JSON.stringify({
        fromAccount,
        toAccount,
        amount: "100.00",
        idempotencyKey: key
    }), { headers, tags: { endpoint: "transfer", mode } });
}

function goodTransfer(response) {
    const ok = check(response, {
        "transfer completes with HTTP 201": result => result.status === 201,
        "transfer returns a completed transaction": result => {
            try { const body = result.json(); return body.transaction?.status === "COMPLETED" && Boolean(body.transaction?._id); }
            catch { return false; }
        }
    });
    failures.add(!ok, { operation: "transfer", mode });
    if (ok) transfers.add(1, { mode });
    return ok;
}

export default function () {
    if (mode === "idempotency") {
        const account = state.accounts.source[(__VU - 1) % state.accounts.source.length];
        const key = keyFor("idempotency");
        const first = transfer(account, state.accounts.receiver, key);
        const firstOk = check(first, {
            "idempotency original completes": result => result.status === 201,
            "idempotency original has transaction ID": result => {
                try { return Boolean(result.json().transaction?._id); } catch { return false; }
            }
        });
        failures.add(!firstOk, { operation: "idempotency_original" });
        if (firstOk) transfers.add(1, { mode: "idempotency" });
        let originalId;
        try { originalId = first.json().transaction?._id; } catch {}

        const replay = transfer(account, state.accounts.receiver, key);
        const replayOk = check(replay, {
            "same-key replay returns HTTP 200": result => result.status === 200,
            "same-key replay returns same transaction": result => {
                try { return result.json().transaction?._id === originalId; } catch { return false; }
            }
        });
        failures.add(!replayOk, { operation: "idempotency_replay" });
        if (replayOk) idempotencyReplays.add(1);
        sleep(0.1);
        return;
    }

    if (mode === "contended") {
        goodTransfer(transfer(state.accounts.hotSource, state.accounts.hotReceiver, keyFor("contended")));
        sleep(0.1);
        return;
    }

    const source = state.accounts.source[(__VU - 1) % state.accounts.source.length];
    const transferResponse = transfer(source, state.accounts.receiver, keyFor(mode));
    if (goodTransfer(transferResponse) && mode === "reversal") {
        const transactionId = transferResponse.json().transaction._id;
        const response = http.post(`${baseUrl}/api/transactions/${transactionId}/reversal`, JSON.stringify({
            idempotencyKey: keyFor("reversal-request")
        }), { headers, tags: { endpoint: "reversal" } });
        if (response.status >= 400 && response.status < 500) {
            let reason = "unavailable";
            try { reason = String(response.json().message || reason).slice(0, 160); } catch {}
            console.warn(`reversal rejected status=${response.status} reason=${reason}`);
        }
        const reversalOk = check(response, {
            "reversal completes with HTTP 201": result => result.status === 201,
            "reversal references original transaction": result => {
                try { return result.json().transaction?.kind === "REVERSAL" && result.json().transaction?.reversalOf === transactionId; }
                catch { return false; }
            }
        });
        failures.add(!reversalOk, { operation: "reversal" });
        if (reversalOk) reversals.add(1);
    }
    sleep(0.1);
}
