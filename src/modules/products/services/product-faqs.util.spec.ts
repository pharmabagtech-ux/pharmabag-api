import { generatedProductFaqs } from './product-faqs.util';

describe('FAQs exported for a product with none saved', () => {
  it('builds them from its facts, without price questions when nobody sells it', () => {
    const q = generatedProductFaqs({ name: 'X Tablet', chemicalComposition: 'Drug 5mg', manufacturer: 'Acme', products: [] })
      .map((f) => f.question);
    expect(q).toEqual([
      'What is the salt composition of X Tablet?',
      'Who manufactures X Tablet?',
      'Can I buy X Tablet in bulk for my pharmacy or hospital?',
      'Is a GST invoice provided for X Tablet?',
    ]);
  });

  it('quotes the cheapest offer', () => {
    const faqs = generatedProductFaqs({
      name: 'X',
      products: [{ mrp: 100, gstPercent: 5, minimumOrderQuantity: 10 }, { mrp: 50, gstPercent: 5, minimumOrderQuantity: 3 }],
    });
    expect(faqs[1].answer).toContain('is 3 units');
  });
});
