import { ArgumentsHost, BadGatewayException, BadRequestException, Catch, ConflictException, ExceptionFilter, HttpException } from "@nestjs/common";
import { VenyaAbortedError, VenyaApiError, VenyaConfigError, VenyaSessionExpiredError, VenyaTimeoutError, VenyaUnreachableError } from "./venya-client";

/**
 * One translation of venya-side failures into HTTP, for every route a
 * venya device can be reached through (console, diagnostics, health,
 * the venya routes themselves) — instead of each controller remembering
 * to do it.
 *
 * Deliberately never a 401: to TRACE's own clients that status means
 * "your TRACE login is invalid", which an expired *venya* session is not.
 */
export function venyaHttpException(error: Error): HttpException {
  if (error instanceof VenyaSessionExpiredError) {
    return new ConflictException({ statusCode: 409, code: "VENYA_SESSION_EXPIRED", message: error.message });
  }
  if (error instanceof VenyaConfigError) {
    return new BadRequestException(error.message);
  }
  if (error instanceof VenyaAbortedError) {
    return new ConflictException({ statusCode: 409, code: "VENYA_REQUEST_CANCELLED", message: error.message });
  }
  return new BadGatewayException({ statusCode: 502, code: "VENYA_UNAVAILABLE", message: error.message });
}

@Catch(VenyaSessionExpiredError, VenyaApiError, VenyaUnreachableError, VenyaTimeoutError, VenyaAbortedError, VenyaConfigError)
export class VenyaExceptionFilter implements ExceptionFilter {
  catch(error: Error, host: ArgumentsHost): void {
    const http = venyaHttpException(error);
    const response = host.switchToHttp().getResponse<{ status(code: number): { json(body: unknown): void } }>();
    response.status(http.getStatus()).json(http.getResponse());
  }
}
