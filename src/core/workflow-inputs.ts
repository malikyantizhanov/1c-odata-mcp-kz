import { catalogCreateBankInput } from "../tools/banks.js";
import { catalogCreateSecurityInput } from "../tools/chart.js";
import { esfCreateDraftInput, avrCreateDraftInput } from "../tools/esf-create.js";
import { esfUpdateDraftInput } from "../tools/esf-update.js";
import { avrSetBasisInput, esfLinkInvoiceInput } from "../tools/esf-write.js";
import { accountingSetOperationEntriesInput } from "../tools/operation-entries.js";
import { payrollCreateVacationAccrualInput } from "../tools/payroll-vacation.js";
import {
  payrollCreatePayrollStatementInput,
  payrollCreateFundTransferInput,
} from "../tools/payroll-write.js";
import { sntCreateDraftInput } from "../tools/snt-create.js";
import { sntCreateImportDraftInput, sntLinkImportReceiptInput } from "../tools/snt-import.js";
import { taxInvoiceFromSaleInput } from "../tools/tax-invoice-from-sale.js";
import { vatCreateOffsetNoticeDraftInput } from "../tools/vat-notice-draft.js";
import {
  documentCreatePowerOfAttorneyInput,
  documentUpdatePowerOfAttorneyInput,
  warehouseCreateKittingInput,
  warehouseUpdateKittingInput,
} from "../tools/write-poa-kitting.js";
import {
  counterpartyCreateCounterpartyInput,
  catalogCreateNomenclatureInput,
  catalogCreateContractInput,
  salesCreateInvoiceInput,
  counterpartyUpdateCounterpartyInput,
  catalogUpdateNomenclatureInput,
  documentCopyDocumentInput,
  counterpartyCreateBankAccountInput,
  counterpartyCreateContactPersonInput,
  entityCreateFolderInput,
  entityMoveToFolderInput,
} from "../tools/write.js";
export const inputs: Record<string, import("zod").z.ZodRawShape> = {
  "write.catalog.create_bank": catalogCreateBankInput,
  "write.catalog.create_security": catalogCreateSecurityInput,
  "write.esf.create_draft": esfCreateDraftInput,
  "write.avr.create_draft": avrCreateDraftInput,
  "write.esf.update_draft": esfUpdateDraftInput,
  "write.avr.set_basis": avrSetBasisInput,
  "write.esf.link_invoice": esfLinkInvoiceInput,
  "write.accounting.set_operation_entries": accountingSetOperationEntriesInput,
  "write.payroll.create_vacation_accrual": payrollCreateVacationAccrualInput,
  "write.payroll.create_payroll_statement": payrollCreatePayrollStatementInput,
  "write.payroll.create_fund_transfer": payrollCreateFundTransferInput,
  "write.snt.create_draft": sntCreateDraftInput,
  "write.snt.create_import_draft": sntCreateImportDraftInput,
  "write.snt.link_import_receipt": sntLinkImportReceiptInput,
  "write.sales.tax_invoice_from_sale": taxInvoiceFromSaleInput,
  "write.vat.create_offset_notice_draft": vatCreateOffsetNoticeDraftInput,
  "write.document.create_power_of_attorney": documentCreatePowerOfAttorneyInput,
  "write.document.update_power_of_attorney": documentUpdatePowerOfAttorneyInput,
  "write.warehouse.create_kitting": warehouseCreateKittingInput,
  "write.warehouse.update_kitting": warehouseUpdateKittingInput,
  "write.counterparty.create_counterparty": counterpartyCreateCounterpartyInput,
  "write.catalog.create_nomenclature": catalogCreateNomenclatureInput,
  "write.catalog.create_contract": catalogCreateContractInput,
  "write.sales.create_invoice": salesCreateInvoiceInput,
  "write.counterparty.update_counterparty": counterpartyUpdateCounterpartyInput,
  "write.catalog.update_nomenclature": catalogUpdateNomenclatureInput,
  "write.document.copy_document": documentCopyDocumentInput,
  "write.counterparty.create_bank_account": counterpartyCreateBankAccountInput,
  "write.counterparty.create_contact_person": counterpartyCreateContactPersonInput,
  "write.entity.create_folder": entityCreateFolderInput,
  "write.entity.move_to_folder": entityMoveToFolderInput,
};
export const targets: Record<string, string> = {
  "tax-invoice": "vat-invoices-issued",
  "power-of-attorney": "powers-of-attorney",
  "create-kitting": "kitting",
  "payroll-statement": "payout-statements",
  "fund-transfer": "fund-transfers",
  "vacation-accrual": "accruals",
  "operation-entries": "manual-entries",
  "esf-draft": "e-invoices",
  "avr-draft": "service-acts",
  "snt-draft": "snt",
  "snt-import-draft": "snt",
  "vat-offset-notice": "vat-offset-notices",
  "create-counterparty": "counterparties",
  "create-contract": "contracts",
  "create-item": "items",
  "create-bank-account": "bank-accounts",
  "create-bank": "banks",
  "create-contact-person": "contact-persons",
  "create-security": "securities",
  "invoice-by-reference": "customer-invoices",
};
export const itemActions: Record<string, [string, string]> = {
  copy: ["write.document.copy_document", "ref"],
  move: ["write.entity.move_to_folder", "ref"],
  "link-invoice": ["write.esf.link_invoice", "esfRef"],
  "set-basis": ["write.avr.set_basis", "avrRef"],
  "link-import-receipt": ["write.snt.link_import_receipt", "sntRef"],
  "patch:counterparties": ["write.counterparty.update_counterparty", "ref"],
  "patch:items": ["write.catalog.update_nomenclature", "ref"],
  "patch:e-invoices": ["write.esf.update_draft", "esfRef"],
  "patch:kitting": ["write.warehouse.update_kitting", "ref"],
  "patch:powers-of-attorney": ["write.document.update_power_of_attorney", "ref"],
};
