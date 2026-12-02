import { Controller, Get, Header, UseGuards } from "@nestjs/common";
import { CachedCollectionsService } from "../live/cached-collections.service";
import { MarketDataService } from "./market-data.service";
import { FirebaseAuthGuard } from "../common/firebase-auth.guard";

/**
 * GET /market-data/market-sentiment — backs the Dashboard's Fear & Greed
 * card (the `market_sentiment/fear_greed` doc, scraped by `fear-greed-meter`;
 * our own index is `fear_greed_computed`). Asks for `fear-greed-meter` to be re-run when
 * the last successful run is older than METER_STALE_MS. That only does anything on the
 * worker: this controller is served by the live service, where no sync job is registered,
 * so ensureFresh logs a warning there and the scheduler is the only thing that scrapes.
 */
/** A run this old counts as stale on read. The scraper runs 09:30-16:00 ET on weekdays, so evenings and weekends are always past this. */
const METER_STALE_MS = 4 * 60 * 60 * 1000;

@Controller("market-data")
// Market data is the product. These read surfaces answered anonymous
// callers, returning full datasets — the policy lived only in a Firestore
// rules file that nothing enforces, because no client talks to Firestore.
@UseGuards(FirebaseAuthGuard)
export class MarketSentimentController {
  constructor(
    private readonly marketData: MarketDataService,
    private readonly cached: CachedCollectionsService,
  ) {}

  @Get("market-sentiment")
  @Header(
    "Cache-Control",
    "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
  )
  async marketSentiment() {
    // The card's value is scraped by fear-greed-meter, every 5 minutes in market hours.
    await this.marketData.ensureFresh("fear-greed-meter", METER_STALE_MS);
    const { market_sentiment } = await this.cached.get(["market_sentiment"]);
    return market_sentiment;
  }

  /**
   * GET /market-data/market-sentiment-history — the composite Fear & Greed
   * value per past trading day (`market_sentiment_history/{date}`), written by
   * the same `fear-greed` job. Backs the Dashboard's F&G history line.
   */
  @Get("market-sentiment-history")
  @Header(
    "Cache-Control",
    "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
  )
  async marketSentimentHistory() {
    await this.marketData.ensureFresh("fear-greed");
    const { market_sentiment_history } = await this.cached.get([
      "market_sentiment_history",
    ]);
    return market_sentiment_history;
  }
}
