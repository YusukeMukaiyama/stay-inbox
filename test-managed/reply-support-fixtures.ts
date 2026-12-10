import type { Faq, Property } from '../src/managed/types'
// Entirely fictional properties; no values or text are taken from owner data.
const faq = (id: string, category: Faq['category'], patterns: string[], template: string): Faq => ({
  id,
  category,
  language: 'en',
  patterns,
  template,
  autoSendOk: false,
})
export const fictionalProperty: Property = {
  id: 'fictional-home',
  tenant_id: 'fictional-tenant',
  name: 'Fictional home',
  external_listing_id: null,
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
export const fictionalInventories = [
  {
    property: fictionalProperty,
    facts: {
      beds: 'One queen bed and two single beds',
      station: 'Lake Station is a 6-minute walk away',
      taxi: 'Taxis can stop at the marked gate; walk 20 metres from there',
    },
    faqs: [
      faq('beds_en', 'amenities', ['number of beds', 'bed sizes'], 'Beds: {{beds}}.'),
      faq('elevator_en', 'amenities', ['elevator', 'lift'], 'There is no elevator. Please use the stairs.'),
      faq(
        'station_access_en',
        'directions',
        ['nearest railway stations walking time', 'walk from station'],
        '{{station}}.',
      ),
      faq('taxi_access_en', 'directions', ['taxi reach entrance', 'cab drop-off location'], '{{taxi}}.'),
    ],
  },
  {
    property: fictionalProperty,
    facts: {},
    faqs: [
      faq(
        'garbage_overflow_en',
        'house_rules',
        ['garbage bin is full', 'where to dispose of rubbish'],
        'If the indoor bin is full, place rubbish in the blue collection box beside the shed.',
      ),
      faq(
        'garbage_sorting_en',
        'house_rules',
        ['rubbish sorting', 'bottles and cans'],
        'Separate bottles and cans from other rubbish.',
      ),
    ],
  },
  {
    property: fictionalProperty,
    facts: { parking_dimensions: '2.2 metres wide, 2.1 metres high and 4.5 metres deep' },
    faqs: [
      faq(
        'laundry_en',
        'amenities',
        ['washing machine', 'clothes dryer', 'bathroom drying'],
        'A washing machine is available. There is no clothes dryer. A bathroom drying function is available.',
      ),
      faq(
        'parking_dimensions_en',
        'parking',
        ['parking space dimensions', 'large cars', 'sports cars'],
        'The parking space is {{parking_dimensions}}. Large vehicles, sports cars and vehicles with loud exhausts are not permitted.',
      ),
      faq(
        'quiet_hours_en',
        'house_rules',
        ['quiet hours', 'smoking rules'],
        'Please keep noise down after 9 PM. Smoking is not allowed anywhere on the property.',
      ),
      faq('parking_en', 'parking', ['private parking', 'parking available'], 'One parking space is available.'),
    ],
  },
]
