/**
 * Route options (Standard / Priority) on the order tools.
 *
 * Every test drives the real VirtualSMSClient with a mocked HTTP adapter, so
 * the request bodies asserted here are the exact bytes the client would send
 * and the responses go through the client's real error mapping.
 */
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { describe, expect, it } from 'vitest';
import { VirtualSMSClient } from './client.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import {
  CreateOrderInput,
  FindCheapestInput,
  GetOrderInput,
  GetPriceInput,
  GetSmsInput,
  ActiveOrdersInput,
  SwapNumberInput,
  TOOL_DEFINITIONS,
  handleActiveOrders,
  handleCheckPrice,
  handleCreateOrder,
  handleFindCheapest,
  handleGetOrder,
  handleGetSms,
  handleSwapNumber,
} from './tools.js';

interface Recorded {
  method: string;
  url: string;
  data: string | undefined;
}

type Route = (req: Recorded) => { status: number; data: unknown };

/** A real client whose HTTP adapter answers from `route` and records each request. */
function mockedClient(route: Route): { client: VirtualSMSClient; requests: Recorded[] } {
  const client = new VirtualSMSClient('https://example.test', 'test-key');
  const requests: Recorded[] = [];
  const http = (client as unknown as { http: { defaults: { adapter: unknown } } }).http;
  http.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const req: Recorded = {
      method: (config.method ?? 'get').toLowerCase(),
      url: config.url ?? '',
      data: typeof config.data === 'string' ? config.data : config.data === undefined ? undefined : JSON.stringify(config.data),
    };
    requests.push(req);
    const { status, data } = route(req);
    const response = { data, status, statusText: String(status), headers: {}, config, request: {} };
    if (status >= 400) {
      throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, {}, {
        ...response,
        headers: new AxiosHeaders(),
      });
    }
    return response;
  };
  return { client, requests };
}

const BASE_ORDER = {
  success: true,
  order_id: '00000000-0000-4000-8000-000000000001',
  phone_number: '+447700900123',
  service: 'tg',
  country: 'GB',
  status: 'waiting',
  created_at: '2026-12-02T09:00:00Z',
  expires_at: '2026-12-02T09:20:00Z',
};

function payload(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('Behaviour 1: create_order without route options sends the same body as before', () => {
  it('posts exactly {"service","country"}', async () => {
    const { client, requests } = mockedClient(() => ({
      status: 200,
      data: { ...BASE_ORDER, price: 0.42, route: 'standard' },
    }));
    const result = await handleCreateOrder(client, CreateOrderInput.parse({ service: 'tg', country: 'GB' }));
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('post');
    expect(requests[0].url).toBe('/api/v1/customer/purchase');
    expect(requests[0].data).toBe('{"service":"tg","country":"GB"}');
    const out = payload(result);
    expect(out.route).toBe('standard');
    expect(out.price).toBe(0.42);
    expect(out).not.toHaveProperty('fell_back');
  });
});

describe('Behaviour 2: create_order with route "priority"', () => {
  it('sends route, fallback and max_price and reports a served Priority order', async () => {
    const { client, requests } = mockedClient(() => ({
      status: 200,
      data: {
        ...BASE_ORDER,
        price: 1.2,
        expires_at: '2026-12-02T09:10:00Z',
        route: 'priority',
        requested_route: 'priority',
        fell_back: false,
      },
    }));
    const result = await handleCreateOrder(
      client,
      CreateOrderInput.parse({ service: 'tg', country: 'GB', route: 'priority', fallback: 'none', max_price: 1.5 }),
    );
    expect(JSON.parse(requests[0].data ?? '{}')).toEqual({
      service: 'tg',
      country: 'GB',
      route: 'priority',
      fallback: 'none',
      max_price: 1.5,
    });
    const out = payload(result);
    expect(out.route).toBe('priority');
    expect(out.requested_route).toBe('priority');
    expect(out.fell_back).toBe(false);
    expect(out.price).toBe(1.2);
    expect(String(out.tip)).toContain('10-minute window');
  });

  it('sends only route when fallback and max_price are not given', async () => {
    const { client, requests } = mockedClient(() => ({
      status: 200,
      data: { ...BASE_ORDER, price: 1.2, route: 'priority', requested_route: 'priority', fell_back: false },
    }));
    await handleCreateOrder(client, CreateOrderInput.parse({ service: 'tg', country: 'GB', route: 'priority' }));
    expect(requests[0].data).toBe('{"service":"tg","country":"GB","route":"priority"}');
  });

  it('reports a fall back to Standard', async () => {
    const { client } = mockedClient(() => ({
      status: 200,
      data: { ...BASE_ORDER, price: 0.42, route: 'standard', requested_route: 'priority', fell_back: true },
    }));
    const out = payload(
      await handleCreateOrder(client, CreateOrderInput.parse({ service: 'tg', country: 'GB', route: 'priority' })),
    );
    expect(out.route).toBe('standard');
    expect(out.requested_route).toBe('priority');
    expect(out.fell_back).toBe(true);
    expect(out.price).toBe(0.42);
  });

  it('rejects invalid route, fallback and max_price before any request', () => {
    expect(CreateOrderInput.safeParse({ service: 'tg', country: 'GB', route: 'fast' }).success).toBe(false);
    expect(CreateOrderInput.safeParse({ service: 'tg', country: 'GB', fallback: 'maybe' }).success).toBe(false);
    expect(CreateOrderInput.safeParse({ service: 'tg', country: 'GB', max_price: 0 }).success).toBe(false);
    expect(CreateOrderInput.safeParse({ service: 'tg', country: 'GB', max_price: -1 }).success).toBe(false);
  });
});

describe('Behaviour 3: get_price shows two prices when the server sends Priority, one when not', () => {
  const catalog = { status: 200, data: { countries: [{ id: 'GB', name: 'United Kingdom', price: 0.42, availability: 'in_stock' }] } };

  it('shows Standard and Priority prices', async () => {
    const { client } = mockedClient((req) =>
      req.url === '/api/v1/price'
        ? { status: 200, data: { price: 0.42, service: 'tg', country: 'GB', priority_price: 1.2, priority_available: true } }
        : catalog,
    );
    const out = payload(await handleCheckPrice(client, GetPriceInput.parse({ service: 'tg', country: 'GB' })));
    expect(out.price_usd).toBe(0.42);
    expect(out.route).toBe('standard');
    expect(out.priority_price_usd).toBe(1.2);
    expect(out.priority_available).toBe(true);
  });

  it('shows only the Standard price when the Priority keys are absent', async () => {
    const { client } = mockedClient((req) =>
      req.url === '/api/v1/price' ? { status: 200, data: { price: 0.42, service: 'tg', country: 'GB' } } : catalog,
    );
    const out = payload(await handleCheckPrice(client, GetPriceInput.parse({ service: 'tg', country: 'GB' })));
    expect(out.price_usd).toBe(0.42);
    expect(out).not.toHaveProperty('priority_price_usd');
    expect(out).not.toHaveProperty('priority_available');
  });

  it('treats priority_price null as not offered', async () => {
    const { client } = mockedClient((req) =>
      req.url === '/api/v1/price'
        ? { status: 200, data: { price: 0.42, priority_price: null, priority_available: false } }
        : catalog,
    );
    const out = payload(await handleCheckPrice(client, GetPriceInput.parse({ service: 'tg', country: 'GB' })));
    expect(out.price_usd).toBe(0.42);
    expect(out).not.toHaveProperty('priority_price_usd');
  });
});

describe('Behaviour 4: route refusals reach the agent with the server message', () => {
  const cases: Array<[number, Record<string, unknown>]> = [
    [403, { error: 'Priority is not enabled for API purchases on this account.', code: 'priority_not_enabled' }],
    [503, { error: 'Priority is not available for this service and country right now. You were not charged.', code: 'priority_unavailable' }],
    [409, { error: 'Price 1.20 is above your max_price 1.00. You were not charged.', code: 'price_above_max', price: 1.2, max_price: 1, route: 'priority' }],
  ];

  for (const [status, body] of cases) {
    it(`${body.code} (${status})`, async () => {
      const { client } = mockedClient(() => ({ status, data: body }));
      const args = CreateOrderInput.parse({ service: 'tg', country: 'GB', route: 'priority', fallback: 'none', max_price: 1 });
      const err = await handleCreateOrder(client, args).then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: Error) => e,
      );
      expect(err.message).toContain(String(body.error));
      expect(err.message).toContain(`code: ${body.code}`);
      // A coded 503 must not be reported as a possible charge.
      expect(err.message).not.toContain('DO NOT blindly retry');
    });
  }

  it('a Priority swap refusal explains how to take Standard', async () => {
    const { client } = mockedClient((req) =>
      req.method === 'get'
        ? { status: 200, data: { ...BASE_ORDER, route: 'priority', swap_available_at: '2000-01-01T00:00:00Z' } }
        : {
            status: 409,
            data: { code: 'no_priority_replacement', error: 'No Priority replacement is available.', standard_available: true, standard_price: 0.42, credit: 0.78 },
          },
    );
    const err = await handleSwapNumber(client, SwapNumberInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' })).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: Error) => e,
    );
    expect(err.message).toContain('No Priority replacement is available.');
    expect(err.message).toContain('accept_standard: true');
    expect(err.message).toContain('standard_price: 0.42');
  });

  it('swap with accept_standard sends the body; a plain swap sends none', async () => {
    const { client, requests } = mockedClient((req) =>
      req.method === 'get'
        ? { status: 200, data: { ...BASE_ORDER, swap_available_at: '2000-01-01T00:00:00Z' } }
        : { status: 200, data: { ...BASE_ORDER, selected_tier: 'standard', route: 'standard', credit: 0.78 } },
    );
    await handleSwapNumber(client, SwapNumberInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' }));
    await handleSwapNumber(client, SwapNumberInput.parse({ order_id: '00000000-0000-4000-8000-000000000001', accept_standard: true, standard_price: 0.42 }));
    const posts = requests.filter((r) => r.method === 'post');
    expect(posts[0].data).toBeUndefined();
    expect(JSON.parse(posts[1].data ?? '{}')).toEqual({ accept_standard: true, standard_price: 0.42 });
  });
});

describe('Behaviour 5: instructions', () => {
  it('no longer tells agents to prefer the cheapest option, and explains Standard vs Priority', () => {
    expect(SERVER_INSTRUCTIONS).not.toContain('prefer the cheapest option');
    expect(SERVER_INSTRUCTIONS).toContain('Standard is the default and the cheapest;');
    expect(SERVER_INSTRUCTIONS).toContain('route: "priority"');
  });
});

describe('route is shown on order reads', () => {
  it('get_order, get_sms and list_orders show route; get_order shows swap_allowed', async () => {
    const { client } = mockedClient((req) =>
      req.url === '/api/v1/customer/orders'
        ? { status: 200, data: { orders: [{ id: '00000000-0000-4000-8000-000000000001', phone_number: '+447700900123', status: 'waiting', route: 'priority' }] } }
        : { status: 200, data: { ...BASE_ORDER, price: 1.2, route: 'priority', swap_allowed: true } },
    );
    const order = payload(await handleGetOrder(client, GetOrderInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' })));
    expect(order.route).toBe('priority');
    expect(order.swap_allowed).toBe(true);
    const sms = payload(await handleGetSms(client, GetSmsInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' })));
    expect(sms.route).toBe('priority');
    const list = payload(await handleActiveOrders(client, ActiveOrdersInput.parse({})));
    expect((list.orders as Array<Record<string, unknown>>)[0].route).toBe('priority');
  });
});

describe('find_cheapest with the current catalog shape (availability band, no count)', () => {
  it('returns in-stock countries sorted by Standard price', async () => {
    const { client } = mockedClient(() => ({
      status: 200,
      data: {
        success: true,
        countries: [
          { id: 'AF', name: 'Afghanistan', price: 1.5, our_price: 1.5, best_price: false, tier: 'standard', availability: 'out_of_stock' },
          { id: 'AR', name: 'Argentina', price: 1.13, our_price: 1.13, best_price: false, tier: 'standard', availability: 'in_stock' },
          { id: 'AO', name: 'Angola', price: 0.7, our_price: 0.7, best_price: false, tier: 'standard', availability: 'low_stock' },
        ],
      },
    }));
    const out = payload(await handleFindCheapest(client, FindCheapestInput.parse({ service: 'tg' })));
    expect(out.route).toBe('standard');
    expect(out.total_available_countries).toBe(2);
    const options = out.cheapest_options as Array<Record<string, unknown>>;
    expect(options.map((o) => o.country)).toEqual(['AO', 'AR']);
    expect(out).not.toHaveProperty('message');
  });
});

describe('tool outputs use only documented public field names', () => {
  const PUBLIC_OUTPUT_FIELDS = new Set([
    'availability',
    'available',
    'cheapest_options',
    'code',
    'count',
    'country',
    'country_name',
    'created_at',
    'currency',
    'expires_at',
    'fell_back',
    'message',
    'messages',
    'order_id',
    'orders',
    'phone_number',
    'price',
    'price_usd',
    'priority_available',
    'priority_price_usd',
    'requested_route',
    'route',
    'service',
    'status',
    'success',
    'swap_allowed',
    'swap_available_at',
    'tip',
    'total_available_countries',
  ]);

  /** Every object key found anywhere in `value`, walking objects and arrays. */
  function fieldNames(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap((item) => fieldNames(item));
    if (value !== null && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [key, ...fieldNames(child)]);
    }
    return [];
  }

  it('every tool output field is a documented public field', async () => {
    const { client } = mockedClient((req) => {
      if (req.url === '/api/v1/price') return { status: 200, data: { price: 0.42, priority_price: 1.2, priority_available: true } };
      if (req.url === '/api/v1/catalog/countries') return { status: 200, data: { countries: [{ id: 'GB', name: 'United Kingdom', price: 0.42, availability: 'in_stock' }] } };
      if (req.url === '/api/v1/customer/orders') return { status: 200, data: { orders: [{ id: '00000000-0000-4000-8000-000000000001', status: 'waiting', route: 'priority' }] } };
      return { status: 200, data: { ...BASE_ORDER, price: 1.2, route: 'priority', requested_route: 'priority', fell_back: false, swap_allowed: true, swap_available_at: '2000-01-01T00:00:00Z' } };
    });
    const texts = [
      (await handleCreateOrder(client, CreateOrderInput.parse({ service: 'tg', country: 'GB', route: 'priority' }))).content[0].text,
      (await handleCheckPrice(client, GetPriceInput.parse({ service: 'tg', country: 'GB' }))).content[0].text,
      (await handleGetOrder(client, GetOrderInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' }))).content[0].text,
      (await handleGetSms(client, GetSmsInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' }))).content[0].text,
      (await handleActiveOrders(client, ActiveOrdersInput.parse({}))).content[0].text,
      (await handleSwapNumber(client, SwapNumberInput.parse({ order_id: '00000000-0000-4000-8000-000000000001' }))).content[0].text,
      (await handleFindCheapest(client, FindCheapestInput.parse({ service: 'tg' }))).content[0].text,
    ];
    for (const text of texts) {
      const out: unknown = JSON.parse(text);
      expect(fieldNames(out).filter((k) => !PUBLIC_OUTPUT_FIELDS.has(k))).toEqual([]);
    }
  });

  it('order tool inputs are exactly the documented options', () => {
    const inputNames = (name: string): string[] => {
      const def = TOOL_DEFINITIONS.find((d) => d.name === name);
      expect(def).toBeDefined();
      return Object.keys((def!.inputSchema as { properties: Record<string, unknown> }).properties).sort();
    };
    expect(inputNames('virtualsms_create_order')).toEqual(['country', 'fallback', 'max_price', 'route', 'service']);
    expect(inputNames('virtualsms_swap_number')).toEqual(['accept_standard', 'order_id', 'standard_price']);
  });
});
