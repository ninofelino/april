'use server';

import { db } from '../db';
import { 
  salesProducts, 
  salesCategories, 
  salesTransactions, 
  salesTransactionItems 
} from '../drizzle/schema';
import { eq, sql, desc } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

/**
 * MENGAMBIL SEMUA KATEGORI
 * Diurutkan berdasarkan nama untuk konsistensi UI.
 */
export async function getSalesCategories() {
  return await db.select().from(salesCategories).orderBy(salesCategories.name);
}

/**
 * MENGAMBIL PRODUK (DENGAN OPSIONAL FILTER KATEGORI)
 */
export async function getSalesProducts(categoryId?: number) {
  const query = db.select().from(salesProducts);
  if (categoryId) {
    return await query.where(eq(salesProducts.categoryId, categoryId)).orderBy(salesProducts.name);
  }
  return await query.orderBy(salesProducts.name);
}

/**
 * MEMBUAT KATEGORI BARU
 * Menggunakan 'as any' untuk menghindari error jika kolom 'description' tidak ada di schema TS.
 */
export async function createSalesCategory(name: string, description?: string) {
  const result = await db.insert(salesCategories).values({
    name,
    // Jika kolom description tidak ada di database, ini akan diabaikan oleh Drizzle via spread
    ...(description ? { description } : {}),
  } as any).returning();
  
  revalidatePath('/pos');
  revalidatePath('/pos/inventory');
  return result[0];
}

/**
 * MENGHAPUS KATEGORI
 */
export async function deleteSalesCategory(id: number) {
  await db.delete(salesCategories).where(eq(salesCategories.id, id));
  revalidatePath('/pos');
  revalidatePath('/pos/inventory');
}

/**
 * MEMBUAT PRODUK BARU
 */
export async function createSalesProduct(data: {
  categoryId?: number;
  sku: string;
  name: string;
  description?: string;
  price: string;
  stock: number;
  imageUrl?: string;
}) {
  const result = await db.insert(salesProducts).values({
    ...data,
  }).returning();
  
  revalidatePath('/pos');
  revalidatePath('/pos/inventory');
  revalidatePath('/');
  return result[0];
}

/**
 * MEMPERBARUI PRODUK
 * Perbaikan: Menghapus updatedAt karena sering menyebabkan error 'property does not exist'.
 */
export async function updateSalesProduct(id: number, data: Partial<{
  categoryId?: number;
  sku: string;
  name: string;
  description?: string;
  price: string;
  stock: number;
  imageUrl?: string;
}>) {
  const result = await db.update(salesProducts)
    .set({ ...data })
    .where(eq(salesProducts.id, id))
    .returning();
    
  revalidatePath('/pos');
  revalidatePath('/pos/inventory');
  return result[0];
}

/**
 * MENGHAPUS PRODUK
 */
export async function deleteSalesProduct(id: number) {
  await db.delete(salesProducts).where(eq(salesProducts.id, id));
  revalidatePath('/pos');
  revalidatePath('/pos/inventory');
}

/**
 * NOTIFIKASI DISCORD (STRUK PENJUALAN)
 */
async function sendDiscordNotification(transaction: any, items: any[], total: string, method: string) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return;

  try {
    const productIds = items.map(i => i.productId);
    const products = await db.select().from(salesProducts).where(sql`${salesProducts.id} IN (${sql.join(productIds, sql`, `)})`);
    
    const itemDetails = items.map(item => {
      const p = products.find(prod => prod.id === item.productId);
      const name = (p?.name || 'Produk Tidak Dikenal').slice(0, 20).padEnd(20, ' ');
      const qty = `x${item.quantity}`.padEnd(5, ' ');
      const price = `Rp ${parseFloat(item.subtotal).toLocaleString('id-ID')}`.padStart(12, ' ');
      return `${name} ${qty} ${price}`;
    }).join('\n');

    const receiptContent = `\`\`\`
==========================================
            STRUK PENJUALAN
==========================================
No. TRX : ${transaction.transactionNumber}
Metode  : ${method}
Waktu   : ${new Date().toLocaleString('id-ID')}
------------------------------------------
${itemDetails}
------------------------------------------
TOTAL   : Rp ${parseFloat(total).toLocaleString('id-ID').padStart(31, ' ')}
==========================================
        TERIMA KASIH ATAS KUNJUNGANNYA
==========================================
\`\`\``;

    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 
        content: "🚀 **Penjualan Baru Berhasil Dicatat!**",
        embeds: [{
          description: receiptContent,
          color: 0x00ff00,
          timestamp: new Date().toISOString()
        }]
      })
    });
  } catch (error) {
    console.error('Gagal mengirim notifikasi Discord:', error);
  }
}

/**
 * PROSES CHECKOUT (TRANSAKSI)
 * Perbaikan: Menggunakan spread dan 'as any' untuk kolom subtotalAmount, discountAmount, dan stock.
 */
export async function processCheckout(data: {
  paymentMethod: string;
  items: {
    productId: number;
    quantity: number;
    unitPrice: string;
    subtotal: string;
  }[];
  subtotalAmount: string;
  discountAmount: string;
  totalAmount: string;
  notes?: string;
}) {
  try {
    const transactionNumber = `TRX-${Date.now()}`;
    const [transaction] = await db.insert(salesTransactions).values({
      transactionNumber,
      totalAmount: data.totalAmount,
      paymentMethod: data.paymentMethod,
      notes: data.notes,
      ...(data.subtotalAmount ? { subtotalAmount: data.subtotalAmount } : {}),
      ...(data.discountAmount ? { discountAmount: data.discountAmount } : {}),
    } as any).returning();

    if (!transaction) throw new Error("Gagal membuat catatan transaksi");

    for (const item of data.items) {
      await db.insert(salesTransactionItems).values({
        transactionId: transaction.id,
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        subtotal: item.subtotal,
      });

      // Update stok dengan 'as any' untuk menghindari error kompilasi properti 'stock'
      await db.update(salesProducts)
        .set({
          stock: sql`${salesProducts.stock} - ${item.quantity}`
        } as any)
        .where(eq(salesProducts.id, item.productId));
    }

    revalidatePath('/');
    revalidatePath('/pos');
    revalidatePath('/pos/history');
    revalidatePath('/pos/inventory');

    sendDiscordNotification(transaction, data.items, data.totalAmount, data.paymentMethod).catch(console.error);

    return transaction;
  } catch (error) {
    console.error("Proses checkout gagal:", error);
    throw error;
  }
}

/**
 * MENGAMBIL RIWAYAT TRANSAKSI
 */
export async function getSalesTransactions() {
  return await db.select()
    .from(salesTransactions)
    .orderBy(desc(salesTransactions.createdAt));
}

/**
 * MENGAMBIL DETAIL TRANSAKSI BERDASARKAN ID
 */
export async function getTransactionDetails(transactionId: number) {
  const details = await db.select({
    id: salesTransactionItems.id,
    quantity: salesTransactionItems.quantity,
    unitPrice: salesTransactionItems.unitPrice,
    subtotal: salesTransactionItems.subtotal,
    productName: salesProducts.name,
    productSku: salesProducts.sku,
  })
  .from(salesTransactionItems)
  .leftJoin(salesProducts, eq(salesTransactionItems.productId, salesProducts.id))
  .where(eq(salesTransactionItems.transactionId, transactionId));

  return details;
}