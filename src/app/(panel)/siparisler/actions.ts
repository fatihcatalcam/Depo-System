'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { db } from '@/db/client';
import { createDelivery, deliverRemaining, reverseDelivery } from '@/domain/orders/deliveries';
import {
  cancelOrder,
  confirmOrder,
  createOrder,
  setFactoryOrdered,
  updateOrder,
  updateOrderNotes,
} from '@/domain/orders/orders';
import { addPayment, deletePayment } from '@/domain/orders/payments';
import { searchCustomers } from '@/domain/parties/parties';
import { currentScope } from '@/lib/auth/current';
import { DomainError, NegativeStockError } from '@/lib/errors';
import { parseRateInput, parseTlInput, TRY_RATE, type Currency } from '@/lib/money';
import { MAX_INSTALLMENTS, PAYMENT_METHODS } from '@/lib/payment-methods';

export interface ActionResult {
  ok: boolean;
  error?: string;
  id?: string;
  /** Stok yetersizken kullaniciya "yine de teslim et" sorabilmek icin. */
  needsStockOverride?: boolean;
}

function toResult(error: unknown): ActionResult {
  if (error instanceof NegativeStockError) {
    return { ok: false, error: error.message, needsStockOverride: true };
  }
  if (error instanceof DomainError) return { ok: false, error: error.message };
  if (error instanceof Error && error.message.startsWith('Geçersiz tutar')) {
    return { ok: false, error: 'Tutar biçimi hatalı. Örnek: 15.000,00' };
  }
  console.error(error);
  return { ok: false, error: 'Beklenmeyen bir hata oluştu.' };
}

function refresh(orderId?: string) {
  revalidatePath('/siparisler');
  revalidatePath('/siparisler/bekleyen');
  revalidatePath('/siparisler/ozet');
  revalidatePath('/sevkiyat/haftalik');
  // Teslimat ve iptal gunluk sevkiyat listesini de degistiriyor.
  revalidatePath('/sevkiyat');
  revalidatePath('/stok');
  revalidatePath('/');
  if (orderId) revalidatePath(`/siparisler/${orderId}`);
}

const lineSchema = z.object({
  /** Duzenlemede mevcut satir: teslim edilen satir bununla korunur. */
  id: z.uuid().optional(),
  itemType: z.enum(['product', 'stock_item', 'custom']),
  productId: z.uuid().nullable().optional(),
  stockItemId: z.uuid().nullable().optional(),
  /** Yalnizca serbest satirda dolu. */
  description: z.string().optional(),
  quantity: z.coerce.number().int().min(1),
  unitPrice: z.string(),
  isGift: z.boolean().optional(),
  /** Kumas rengi: takimin bazasi/basligi ya da tek parcanin kendisi. */
  colors: z
    .array(z.object({ baseStockItemId: z.uuid(), code: z.string().trim().min(1).max(40) }))
    .max(10)
    .optional(),
});

/** Dukkanin elle yazdigi fis numarasi; olusturmada ve duzenlemede ayni. */
const receiptNoSchema = z.string().max(50, 'Fiş no en fazla 50 karakter olabilir.').optional();

/** Fatura alanlari hem olusturmada hem duzenlemede ayni. */
const invoiceShape = {
  invoiceTitle: z.string().optional(),
  invoiceTaxOffice: z.string().optional(),
  invoiceTaxNumber: z.string().optional(),
  invoiceAddress: z.string().optional(),
  invoiceNo: z.string().optional(),
  invoiceDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fatura tarihi geçersiz.')
    .or(z.literal(''))
    .optional(),
};

/**
 * Bos metin "otomatik hesapla" demek, gonderilmemesi "dokunma" demek.
 * Ikisini ayirmak sart: teslimat planini duzenlemek elle yazilan toplami
 * silmemeli.
 */
function parseManualTotal(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  return value.trim() === '' ? null : parseTlInput(value);
}

/**
 * Formdan gelen para birimi ve kuru alan katmaninin bekledigi bicime cevirir.
 *
 * TL'de kur hic gonderilmez: kuru tanim geregi 1,0000 ve alan katmani onu
 * kendisi koyuyor. Bos birakilmis kur `undefined` olarak geciyor ki
 * "degistirme" ile "sifirla" birbirine karismasin.
 */
function currencyFields(
  currency?: Currency,
  exchangeRate?: string,
): { currency?: Currency; exchangeRate?: number } {
  if (!currency) return {};
  if (currency === 'TRY') return { currency, exchangeRate: TRY_RATE };
  const trimmed = exchangeRate?.trim();
  return { currency, exchangeRate: trimmed ? parseRateInput(trimmed) : undefined };
}

/** Taksit sayisi; bos tek cekim. Yontemle uyumu alan katmani denetliyor. */
const installmentsSchema = z.number().int().min(1).max(MAX_INSTALLMENTS).nullable().optional();

const orderSchema = z.object({
  ...invoiceShape,
  // Yeni sipariste zorunlu: prim buna gore hesaplaniyor, sonradan "bunu kim
  // satmisti" diye hatirlamak mumkun olmuyor.
  salespersonId: z.uuid({ error: 'Satıcı seçin.' }),
  // Ikisinden biri: kayitli musteri ya da yeni musteri adi.
  customerId: z.uuid().optional(),
  newCustomerName: z.string().optional(),
  receiptNo: receiptNoSchema,
  orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tarih geçersiz.'),
  currency: z.enum(['TRY', 'USD', 'EUR']).optional(),
  exchangeRate: z.string().optional(),
  plannedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  deliveryAddress: z.string().min(1, 'Teslimat adresi girin.'),
  deliveryCity: z.string().optional(),
  deliveryDistrict: z.string().optional(),
  deliveryCountry: z.string().optional(),
  deliveryPhone: z.string().optional(),
  deliveryPhone2: z.string().optional(),
  deliveryNotes: z.string().optional(),
  discount: z.string().optional(),
  manualTotal: z.string().optional(),
  /** Siparis alinirken pesin alinan ucretler; nakit + kart gibi birden fazla olabilir. */
  deposits: z
    .array(
      z.object({
        amount: z.string().min(1),
        method: z.enum(PAYMENT_METHODS),
        installments: installmentsSchema,
      }),
    )
    .optional(),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1, 'En az bir satır ekleyin.'),
});

export async function createOrderAction(input: unknown): Promise<ActionResult> {
  const parsed = orderSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  const newCustomerName = parsed.data.newCustomerName?.trim();
  if (!parsed.data.customerId && !newCustomerName) {
    return { ok: false, error: 'Kayıtlı bir müşteri seçin veya yeni müşteri adı girin.' };
  }

  try {
    const order = await createOrder(db, await currentScope(), {
      customerId: parsed.data.customerId,
      newCustomer: newCustomerName
        ? {
            name: newCustomerName,
            // Siparis formundaki teslimat bilgileri yeni musteriye de yazilir;
            // bir dahakine adres ve telefon hazir gelir.
            phone: parsed.data.deliveryPhone,
            address: parsed.data.deliveryAddress,
            city: parsed.data.deliveryCity,
            district: parsed.data.deliveryDistrict,
          }
        : undefined,
      receiptNo: parsed.data.receiptNo,
      orderDate: parsed.data.orderDate,
      ...currencyFields(parsed.data.currency, parsed.data.exchangeRate),
      salespersonId: parsed.data.salespersonId,
      plannedDeliveryDate: parsed.data.plannedDeliveryDate ?? null,
      deliveryAddress: parsed.data.deliveryAddress,
      deliveryCity: parsed.data.deliveryCity,
      deliveryDistrict: parsed.data.deliveryDistrict,
      deliveryCountry: parsed.data.deliveryCountry,
      deliveryPhone: parsed.data.deliveryPhone,
      deliveryPhone2: parsed.data.deliveryPhone2,
      deliveryNotes: parsed.data.deliveryNotes,
      notes: parsed.data.notes,
      discountKurus: parsed.data.discount ? parseTlInput(parsed.data.discount) : 0,
      manualTotalKurus: parseManualTotal(parsed.data.manualTotal),
      invoiceTitle: parsed.data.invoiceTitle,
      invoiceTaxOffice: parsed.data.invoiceTaxOffice,
      invoiceTaxNumber: parsed.data.invoiceTaxNumber,
      invoiceAddress: parsed.data.invoiceAddress,
      invoiceNo: parsed.data.invoiceNo,
      invoiceDate: parsed.data.invoiceDate,
      deposits: (parsed.data.deposits ?? []).map((deposit) => ({
        amountKurus: parseTlInput(deposit.amount),
        method: deposit.method,
        installments: deposit.installments ?? null,
        paidAt: parsed.data.orderDate,
        notes: 'Kapora',
      })),
      lines: parsed.data.lines.map((line) => ({
        itemType: line.itemType,
        productId: line.productId ?? null,
        stockItemId: line.stockItemId ?? null,
        description: line.description,
        quantity: line.quantity,
        unitPriceKurus: parseTlInput(line.unitPrice || '0'),
        isGift: line.isGift ?? false,
        colors: line.colors,
      })),
    });
    refresh();
    return { ok: true, id: order.id };
  } catch (error) {
    return toResult(error);
  }
}

/**
 * Kismi guncelleme: yalnizca gonderilen alanlar degisir.
 *
 * `lines` istege bagli — teslimat planini duzenlerken satirlar gonderilmez.
 * `discount` da istege bagli ve gonderilmediginde mevcut iskonto korunur;
 * aksi halde adres degistirmek siparisin iskontosunu sifirlardi.
 */
const orderPatchSchema = z.object({
  ...invoiceShape,
  // Duzenlemede bos birakilabilir: alan eklenmeden once acilmis siparislerin
  // saticisi bilinmiyor, tarih duzeltmek icin satici secmek zorunda kalinmasin.
  salespersonId: z.uuid().or(z.literal('')).optional(),
  // Musteri degisikligi: kayitli musteri ya da yeni musteri adi; ikisi de
  // yoksa musteri degismez.
  customerId: z.uuid().optional(),
  newCustomerName: z.string().optional(),
  receiptNo: receiptNoSchema,
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tarih geçersiz.')
    .optional(),
  plannedDeliveryDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  deliveryAddress: z.string().min(1, 'Teslimat adresi girin.').optional(),
  deliveryCity: z.string().optional(),
  deliveryDistrict: z.string().optional(),
  deliveryCountry: z.string().optional(),
  deliveryPhone: z.string().optional(),
  deliveryPhone2: z.string().optional(),
  deliveryNotes: z.string().optional(),
  currency: z.enum(['TRY', 'USD', 'EUR']).optional(),
  exchangeRate: z.string().optional(),
  discount: z.string().optional(),
  manualTotal: z.string().optional(),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1, 'En az bir satır ekleyin.').optional(),
});

export async function updateOrderAction(id: string, input: unknown): Promise<ActionResult> {
  const parsed = orderPatchSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  try {
    const newCustomerName = parsed.data.newCustomerName?.trim();
    await updateOrder(db, await currentScope(), id, {
      customerId: parsed.data.customerId,
      newCustomer: newCustomerName
        ? {
            name: newCustomerName,
            phone: parsed.data.deliveryPhone,
            address: parsed.data.deliveryAddress,
            city: parsed.data.deliveryCity,
            district: parsed.data.deliveryDistrict,
          }
        : undefined,
      receiptNo: parsed.data.receiptNo,
      orderDate: parsed.data.orderDate,
      salespersonId:
        parsed.data.salespersonId !== undefined ? parsed.data.salespersonId || null : undefined,
      plannedDeliveryDate: parsed.data.plannedDeliveryDate,
      deliveryAddress: parsed.data.deliveryAddress,
      deliveryCity: parsed.data.deliveryCity,
      deliveryDistrict: parsed.data.deliveryDistrict,
      deliveryCountry: parsed.data.deliveryCountry,
      deliveryPhone: parsed.data.deliveryPhone,
      deliveryPhone2: parsed.data.deliveryPhone2,
      deliveryNotes: parsed.data.deliveryNotes,
      notes: parsed.data.notes,
      ...currencyFields(parsed.data.currency, parsed.data.exchangeRate),
      discountKurus:
        parsed.data.discount !== undefined ? parseTlInput(parsed.data.discount || '0') : undefined,
      manualTotalKurus: parseManualTotal(parsed.data.manualTotal),
      invoiceTitle: parsed.data.invoiceTitle,
      invoiceTaxOffice: parsed.data.invoiceTaxOffice,
      invoiceTaxNumber: parsed.data.invoiceTaxNumber,
      invoiceAddress: parsed.data.invoiceAddress,
      invoiceNo: parsed.data.invoiceNo,
      invoiceDate: parsed.data.invoiceDate,
      lines: parsed.data.lines?.map((line) => ({
        id: line.id,
        itemType: line.itemType,
        productId: line.productId ?? null,
        stockItemId: line.stockItemId ?? null,
        description: line.description,
        quantity: line.quantity,
        unitPriceKurus: parseTlInput(line.unitPrice || '0'),
        isGift: line.isGift ?? false,
        colors: line.colors,
      })),
    });
    refresh(id);
    return { ok: true, id };
  } catch (error) {
    return toResult(error);
  }
}

export async function confirmOrderAction(id: string): Promise<ActionResult> {
  try {
    await confirmOrder(db, await currentScope(), id);
    refresh(id);
    return { ok: true, id };
  } catch (error) {
    return toResult(error);
  }
}

export async function cancelOrderAction(id: string): Promise<ActionResult> {
  try {
    await cancelOrder(db, await currentScope(), id);
    refresh(id);
    return { ok: true, id };
  } catch (error) {
    return toResult(error);
  }
}

/**
 * Yanlislikla girilen teslimati geri alir (ornegin kismen teslim edilmis
 * sipariste sevkiyattaki "Teslim edildi"ye basilmis). Mal stoga doner,
 * siparis durumu yeniden hesaplanir.
 */
export async function reverseDeliveryAction(deliveryId: string): Promise<ActionResult> {
  const parsed = z.uuid().safeParse(deliveryId);
  if (!parsed.success) return { ok: false, error: 'Teslimat bulunamadı.' };
  try {
    const { orderId } = await reverseDelivery(db, await currentScope(), parsed.data);
    refresh(orderId);
    return { ok: true, id: orderId };
  } catch (error) {
    return toResult(error);
  }
}

const deliverySchema = z.object({
  deliveredBy: z.string().optional(),
  receiverName: z.string().optional(),
  notes: z.string().optional(),
  idempotencyKey: z.string().min(1),
  allowNegativeStock: z.boolean().optional(),
  lines: z
    .array(z.object({ orderLineComponentId: z.uuid(), quantity: z.coerce.number().int().min(1) }))
    .min(1, 'Teslim edilecek en az bir parça seçin.'),
});

export async function createDeliveryAction(
  orderId: string,
  input: unknown,
): Promise<ActionResult> {
  const parsed = deliverySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  try {
    const delivery = await createDelivery(db, await currentScope(), { orderId, ...parsed.data });
    refresh(orderId);
    return { ok: true, id: delivery.id };
  } catch (error) {
    return toResult(error);
  }
}

/**
 * Sevkiyat ekranindaki "Teslim edildi": sipariste kalan ne varsa hepsini
 * teslim eder. Stok yetmiyorsa `needsStockOverride` ile geri doner, kullanici
 * onaylarsa ayni cagri `allowNegativeStock` ile tekrarlanir.
 */
export async function deliverStopAction(
  orderId: string,
  input: { allowNegativeStock?: boolean; receiverName?: string } = {},
): Promise<ActionResult> {
  try {
    const delivery = await deliverRemaining(db, await currentScope(), orderId, {
      allowNegativeStock: input.allowNegativeStock ?? false,
      receiverName: input.receiverName,
    });
    refresh(orderId);
    return { ok: true, id: delivery.id };
  } catch (error) {
    return toResult(error);
  }
}

const paymentSchema = z.object({
  amount: z.string().min(1, 'Tutar girin.'),
  method: z.enum(PAYMENT_METHODS),
  installments: installmentsSchema,
  isDeposit: z.boolean().optional(),
  paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tarih geçersiz.'),
  notes: z.string().optional(),
});

export async function addPaymentAction(orderId: string, input: unknown): Promise<ActionResult> {
  const parsed = paymentSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  try {
    await addPayment(db, await currentScope(), {
      orderId,
      amountKurus: parseTlInput(parsed.data.amount),
      method: parsed.data.method,
      installments: parsed.data.installments ?? null,
      isDeposit: parsed.data.isDeposit ?? false,
      paidAt: parsed.data.paidAt,
      notes: parsed.data.notes,
    });
    refresh(orderId);
    return { ok: true };
  } catch (error) {
    return toResult(error);
  }
}

export async function deletePaymentAction(
  orderId: string,
  paymentId: string,
): Promise<ActionResult> {
  try {
    await deletePayment(db, await currentScope(), paymentId);
    refresh(orderId);
    return { ok: true };
  } catch (error) {
    return toResult(error);
  }
}

export async function searchCustomersAction(query: string) {
  const list = await searchCustomers(db, await currentScope(), { query, limit: 15 });
  return list.map((customer) => ({
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    address: customer.address,
    city: customer.city,
    district: customer.district,
  }));
}

/** Siparis kodunun basindaki tik: butun urunler fabrikaya siparis gecildi. */
export async function setFactoryOrderedAction(id: string, ordered: boolean): Promise<ActionResult> {
  if (!z.uuid().safeParse(id).success || typeof ordered !== 'boolean') {
    return { ok: false, error: 'Geçersiz istek.' };
  }
  try {
    await setFactoryOrdered(db, await currentScope(), id, ordered);
    refresh(id);
    return { ok: true, id };
  } catch (error) {
    return toResult(error);
  }
}

const notesSchema = z.string().max(2000, 'Not en fazla 2000 karakter olabilir.');

export async function updateOrderNotesAction(id: string, notes: unknown): Promise<ActionResult> {
  const parsed = notesSchema.safeParse(notes);
  if (!z.uuid().safeParse(id).success || !parsed.success) {
    return { ok: false, error: parsed.success ? 'Geçersiz istek.' : parsed.error.issues[0].message };
  }
  try {
    await updateOrderNotes(db, await currentScope(), id, parsed.data);
    refresh(id);
    return { ok: true, id };
  } catch (error) {
    return toResult(error);
  }
}
