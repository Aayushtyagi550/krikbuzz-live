import bcrypt from "bcrypt";
import jwt, { type SignOptions } from "jsonwebtoken";
import { Pool } from "pg";
import { AppError } from "../../middleware/errorHandler.js";
import type { LoginInput, SignupInput } from "./auth.schema.js";

export type UserRole = "fan" | "admin";

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
}

interface UserRow extends PublicUser {
  password_hash: string;
}

interface TokenPayload {
  sub: string;
  role: UserRole;
}

const BCRYPT_ROUNDS = 10;

export class AuthService {
  constructor(
    private readonly pool: Pool,
    private readonly jwtSecret: string,
    private readonly jwtExpiresIn: string
  ) {}

  private signToken(user: PublicUser): string {
    const payload: TokenPayload = { sub: user.id, role: user.role };
    const options: SignOptions = {
      expiresIn: this.jwtExpiresIn as SignOptions["expiresIn"],
    };
    return jwt.sign(payload, this.jwtSecret, options);
  }

  async signup(input: SignupInput): Promise<AuthResult> {
    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

    try {
      // Role is always hardcoded to 'fan'; admins are only created via the seed script.
      const { rows } = await this.pool.query<PublicUser>(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role`,
        [input.email, passwordHash, input.name]
      );
      const user = rows[0];
      return { token: this.signToken(user), user };
    } catch (err) {
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        throw new AppError(409, "Email already registered");
      }
      throw err;
    }
  }

  async login(input: LoginInput): Promise<AuthResult> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT id, email, password_hash, name, role
       FROM users
       WHERE email = $1`,
      [input.email]
    );

    const row = rows[0];
    if (!row) {
      throw new AppError(401, "Invalid email or password");
    }

    const valid = await bcrypt.compare(input.password, row.password_hash);
    if (!valid) {
      throw new AppError(401, "Invalid email or password");
    }

    const user: PublicUser = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    };
    return { token: this.signToken(user), user };
  }

  async authenticateToken(token: string): Promise<PublicUser | null> {
    try {
      const decoded = jwt.verify(token, this.jwtSecret) as jwt.JwtPayload;
      const userId = typeof decoded.sub === "string" ? decoded.sub : null;
      if (!userId) {
        return null;
      }

      const { rows } = await this.pool.query<PublicUser>(
        `SELECT id, email, name, role
         FROM users
         WHERE id = $1`,
        [userId]
      );
      return rows[0] ?? null;
    } catch {
      return null;
    }
  }
}
