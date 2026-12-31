import { MasterProductsBulkService } from './master-products-bulk.service';

describe('optional page-content columns in the catalogue upload', () => {
  const svc: any = Object.create(MasterProductsBulkService.prototype);
  svc.logger = { warn: jest.fn() };

  it('changes nothing for a sheet that has none of the new columns', () => {
    expect(svc.optionalPageContent({ SKU: 'PB1', 'Product name': 'X', Description: 'd' })).toEqual({});
  });
  it('reads present, non-blank columns only', () => {
    expect(
      svc.optionalPageContent({ 'Page Intro': ' Hello ', 'Side Effects': '', 'Pack Size': '10 tablets', 'Meta Title': '   ' }),
    ).toEqual({ pageIntro: 'Hello', packSize: '10 tablets' });
  });
  it('parses the FAQ column and skips a malformed one', () => {
    expect(svc.optionalPageContent({ FAQ: '[{"question":"Q","answer":"A"},{"question":"only"}]' })).toEqual({
      faq: [{ question: 'Q', answer: 'A' }],
    });
    expect(svc.optionalPageContent({ FAQ: 'not json' })).toEqual({});
  });
});
