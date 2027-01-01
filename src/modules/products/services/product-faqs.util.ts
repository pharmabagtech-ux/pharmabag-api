import { calculateNetUnitPrice } from '../../../common/pricing/ptr.util';

/**
 * The FAQs a product page shows when none are saved on the product.
 * MIRRORS productFaqs() in pharmabag-web (apps/buyer/src/lib/seo/content.ts):
 * change the wording in both places.
 */
const SITE_NAME = 'PharmaBag';
const MIN_ORDER_VALUE_INR = 10000;

const inr = (v: number) => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export function generatedProductFaqs(p: any): { question: string; answer: string }[] {
  const listing = (p.products ?? [])
    .map((l: any) => ({
      price: calculateNetUnitPrice(l.mrp, l.gstPercent, l.discountType, l.discountMeta) ?? l.mrp,
      mrp: l.mrp,
      gstPercent: l.gstPercent,
      moq: l.minimumOrderQuantity || 1,
    }))
    .filter((l: any) => typeof l.price === 'number' && l.price > 0)
    .sort((a: any, b: any) => a.price - b.price)[0];
  const faqs: { question: string; answer: string }[] = [];
  const add = (question: string, answer: string) => faqs.push({ question, answer });

  if (listing?.price) {
    const mrp = listing.mrp && listing.mrp > listing.price ? `, against a printed MRP of ${inr(listing.mrp)}` : '';
    add(
      `What is the wholesale price of ${p.name}?`,
      `${p.name} is available on ${SITE_NAME} at a wholesale net rate starting from ${inr(listing.price)} per unit, exclusive of GST${mrp}. Rates are set by verified suppliers and vary with order quantity and the scheme offered.`,
    );
  }
  if (listing?.moq) {
    add(
      `What is the minimum order quantity for ${p.name}?`,
      `The minimum order quantity for ${p.name} is ${listing.moq} units. Every order line on ${SITE_NAME} must also reach a value of ${inr(MIN_ORDER_VALUE_INR)} including GST, so the effective minimum may be higher for lower-priced items.`,
    );
  }
  if (p.chemicalComposition?.trim()) {
    add(
      `What is the salt composition of ${p.name}?`,
      `${p.name} contains ${p.chemicalComposition.trim()}. Always confirm the composition and strength against the product pack and the prescribing information before dispensing.`,
    );
  }
  if (p.manufacturer?.trim()) {
    add(
      `Who manufactures ${p.name}?`,
      `${p.name} is marketed by ${p.manufacturer.trim()}. ${SITE_NAME} sources it through verified wholesale suppliers who hold valid drug licences.`,
    );
  }
  add(
    `Can I buy ${p.name} in bulk for my pharmacy or hospital?`,
    `Yes. ${SITE_NAME} is a B2B wholesale platform serving retail pharmacies, hospitals, clinics and distributors across India. Buyers complete a one-time verification with a drug licence and GST or PAN details, after which ${p.name} can be ordered in bulk with a GST invoice and pan-India delivery.`,
  );
  const gst = typeof listing?.gstPercent === 'number' ? ` of ${listing.gstPercent}%` : '';
  add(
    `Is a GST invoice provided for ${p.name}?`,
    `Yes. Every order placed on ${SITE_NAME}, including ${p.name}, is billed with a GST invoice from the supplying wholesaler at the applicable GST rate${gst}.`,
  );
  return faqs;
}
