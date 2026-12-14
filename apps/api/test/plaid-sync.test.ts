import {describe,it,expect} from "vitest";
import {syncDecision,type BankRow} from "../src/providers/plaid-sync.js";
const row:BankRow={id:"plaid:abc",date:"2026-12-13",payee:"Market",originalDescription:"Market",amountMinor:-1000,currency:"USD",pending:false,bankCategory:"FOOD_AND_DRINK_GROCERIES"};
describe("Plaid automatic sync safety",()=>{
 it("posts ordinary purchases and recognizable income",()=>{expect(syncDecision(row,"a","USD","",[])).toBe("expense");expect(syncDecision({...row,amountMinor:1000,bankCategory:"INCOME_WAGES"},"a","USD","",[])).toBe("income");});
 it("does not post pending or transfers and uncertain credits",()=>{expect(syncDecision({...row,pending:true},"a","USD","",[])).toBe("pending");expect(syncDecision({...row,bankCategory:"TRANSFER_OUT_ACCOUNT_TRANSFER"},"a","USD","",[])).toBe("hold");expect(syncDecision({...row,amountMinor:1000,bankCategory:undefined},"a","USD","",[])).toBe("hold");});
 it("does not recreate imported or deleted IDs and holds cross-account IDs",()=>{const old={date:row.date,amount_minor:-1000,account_id:"a",counter_account_id:null,provider_transaction_id:"csv:a:plaid:abc",deleted:1};expect(syncDecision(row,"a","USD","",[old])).toBe("duplicate");expect(syncDecision(row,"b","USD","",[old])).toBe("hold");});
 it("holds possible manual duplicates, mismatched currency and pre-opening dates",()=>{expect(syncDecision(row,"a","USD","",[{date:row.date,amount_minor:-1000,account_id:"a",counter_account_id:null,provider_transaction_id:null,deleted:0}])).toBe("hold");expect(syncDecision(row,"a","EUR","",[])).toBe("hold");expect(syncDecision(row,"a","USD","2026-12-13",[])).toBe("hold");});
});
