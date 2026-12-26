import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import csv from 'csv-parser';
import { Readable } from 'stream';
import slugify from 'slugify';
import { AdminQuerySuggestionsDto } from './dto/query-suggestions.dto';
import {
  UserStatus,
  OrderStatus,
  PaymentStatus,
  PaymentVerificationStatus,
  ProductApprovalStatus,
  TicketStatus,
  Prisma,
  VerificationStatus,
} from '@prisma/client';
import { StorageService, sanitizeImageBaseName } from '../storage/storage.service';
import { PrismaService } from '../../database/prisma.service';
import { isApprovedForActivation } from '../../common/products/approval-rule';
import { QueryUsersDto } from './dto/query-users.dto';
import { QuerySellersDto } from './dto/query-sellers.dto';
import { AdminQueryProductsDto } from './dto/query-products.dto';
import { AdminQueryOrdersDto } from './dto/query-orders.dto';
import { AdminQueryPaymentsDto } from './dto/query-payments.dto';
import { AdminQuerySettlementsDto } from './dto/query-settlements.dto';
import { calculateSettlement } from '../../common/settlements/settlement.util';
import { AdminQueryTicketsDto } from './dto/query-tickets.dto';
import { AdminUpdateOrderStatusDto } from './dto/admin-update-order-status.dto';
import { AdminUpdateTicketStatusDto } from './dto/admin-update-ticket-status.dto';
import { AdminReplyTicketDto } from './dto/admin-reply-ticket.dto';
import { NotificationsService } from '../notifications/notifications.service';


@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly storage: StorageService,
  ) {}


  // ════════════════════════════════════════════════════════
  // DASHBOARD
  // ════════════════════════════════════════════════════════

  async getDashboard(params: { dateFrom?: string; dateTo?: string } = {}) {
    try {
      const { dateFrom, dateTo } = params;
      const dateWhere: any = {};
      if (dateFrom || dateTo) {
        dateWhere.createdAt = {};
        if (dateFrom) dateWhere.createdAt.gte = new Date(dateFrom);
        if (dateTo) dateWhere.createdAt.lte = new Date(dateTo);
      }

      const [
        totalUsers,
        totalBuyers,
        totalSellers,
        totalOrders,
        revenueResult,
        pendingRevenueResult,
        commissionResult,
        pendingOrders,
        pendingPayments,
        pendingSettlements,
        totalProducts,
        openTickets,
        blockedUsers,
        recentOrders,
        referralStats,
        pendingProductRequests,
      ] = await Promise.all([
        this.prisma.user.count({ where: dateWhere }),
        this.prisma.user.count({ where: { role: 'BUYER', ...dateWhere } }),
        this.prisma.user.count({ where: { role: 'SELLER', ...dateWhere } }),
        this.prisma.order.count({ where: dateWhere }),
        /**
         * Money actually collected.
         *
         * This used to aggregate every order in the window with no filter at
         * all, so a cancelled order inflated the headline figure permanently
         * and an order nobody had paid for counted exactly like a settled one.
         * Cancelled and returned orders are now excluded and the payment has
         * to have succeeded.
         *
         * `pendingRevenue` below carries what that number was quietly folding
         * in, so nothing vanishes from the page — it just stops being counted
         * as revenue.
         */
        this.prisma.order.aggregate({
          where: {
            ...dateWhere,
            orderStatus: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED] },
            paymentStatus: PaymentStatus.SUCCESS,
          },
          _sum: { totalAmount: true },
        }),
        // Live orders still awaiting payment — expected, not earned.
        this.prisma.order.aggregate({
          where: {
            ...dateWhere,
            orderStatus: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED] },
            paymentStatus: { not: PaymentStatus.SUCCESS },
          },
          _sum: { totalAmount: true },
        }),
        // What the platform itself earns: the commission already booked on
        // settlement rows. The figure above is what buyers paid sellers, which
        // is turnover flowing through the platform, not its income.
        this.prisma.sellerSettlement.aggregate({
          where: dateWhere,
          _sum: { commission: true },
        }),
        this.prisma.order.count({
          where: { orderStatus: OrderStatus.PLACED, ...dateWhere },
        }),
        this.prisma.payment.count({
          where: {
            verificationStatus: PaymentVerificationStatus.PENDING,
            ...dateWhere,
          },
        }),
        this.prisma.sellerSettlement.count({
          where: { payoutStatus: 'PENDING', ...dateWhere },
        }),
        this.prisma.product.count({
          where: { deletedAt: null, ...dateWhere },
        }),
        this.prisma.ticket.count({
          where: {
            status: { in: [TicketStatus.OPEN, TicketStatus.IN_PROGRESS] },
            ...dateWhere,
          },
        }),
        this.prisma.user.count({
          where: { status: UserStatus.BLOCKED, ...dateWhere },
        }),
        this.prisma.order.findMany({
          where: dateWhere,
          take: 5,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            totalAmount: true,
            orderStatus: true,
            paymentStatus: true,
            createdAt: true,
            buyer: { select: { id: true, phone: true } },
          },
        }),
        this.prisma.order.aggregate({
          where: {
            referralCodeId: { not: null },
            orderStatus: OrderStatus.DELIVERED,
            ...dateWhere,
          },
          _count: { id: true },
          _sum: { totalAmount: true },
        }),
        (this.prisma as any).productRequest.count({
          where: { status: 'PENDING', ...dateWhere },
        }),
      ]);

      return {
        totalUsers,
        totalBuyers,
        totalSellers,
        blockedUsers,
        totalOrders,
        totalRevenue: revenueResult?._sum?.totalAmount ?? 0,
        pendingRevenue: pendingRevenueResult?._sum?.totalAmount ?? 0,
        platformCommission: commissionResult?._sum?.commission ?? 0,
        totalProducts,
        pendingOrders,
        pendingPayments,
        pendingSettlements,
        openTickets,
        recentOrders,
        referralCount: (referralStats as any)?._count?.id ?? 0,
        referralRevenue: (referralStats as any)?._sum?.totalAmount ?? 0,
        pendingProductRequests,
      };
    } catch (error) {
      this.logger.error(`Failed to fetch dashboard metrics: ${error.message}`, error.stack);
      throw error; // Re-throw so NestJS returns 500 but we at least see the log on Render
    }
  }

  // ════════════════════════════════════════════════════════
  // USER MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getAllUsers(query: QueryUsersDto) {
    const { role, status, search, dateFrom, dateTo, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.UserWhereInput = {};
    if (role) where.role = role;
    if (status) where.status = status;

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) (where.createdAt as any).gte = new Date(dateFrom);
      if (dateTo) (where.createdAt as any).lte = new Date(dateTo);
    }

    if (search) {
      where.OR = [
        { phone: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { buyerProfile: { legalName: { contains: search, mode: 'insensitive' } } },
        { sellerProfile: { companyName: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          phone: true,
          email: true,
          role: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          buyerProfile: true,
          sellerProfile: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getUserById(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        buyerProfile: true,
        sellerProfile: {
          select: {
            id: true,
            companyName: true,
            gstNumber: true,
            panNumber: true,
            address: true,
            city: true,
            state: true,
            pincode: true,
            // @ts-ignore
            email: true,
            // @ts-ignore
            fssaiNumber: true,
            // @ts-ignore
            bankAccount: true,
            // @ts-ignore
            cancelCheck: true,
            drugLicenseNumber: true,
            drugLicenseUrl: true,
            drugLicenseExpiry: true,
            drugLicenseNumber2: true,
            drugLicenseUrl2: true,
            drugLicenseExpiry2: true,
            verificationStatus: true,
            updatedAt: true,
          }
        },
        _count: { select: { orders: true, reviews: true, tickets: true } },
      },
    });

    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async updateUser(userId: string, payload: any) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { sellerProfile: true, buyerProfile: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const { sellerProfile, buyerProfile, ...userUpdateData } = payload;
    const transaction: any[] = [];

    if (Object.keys(userUpdateData).length > 0) {
      transaction.push(
        this.prisma.user.update({
          where: { id: userId },
          data: userUpdateData,
        })
      );
    }

    if (sellerProfile && user.sellerProfile) {
      transaction.push(
        this.prisma.sellerProfile.update({
          where: { userId },
          data: sellerProfile,
        })
      );
    }

    if (buyerProfile && user.buyerProfile) {
      transaction.push(
        this.prisma.buyerProfile.update({
          where: { userId },
          data: buyerProfile,
        })
      );
    }

    if (transaction.length > 0) {
      await this.prisma.$transaction(transaction);
    }

    this.logger.log(`User ${userId} updated by admin`);
    return this.getUserById(userId);
  }

  /**
   * The sellers list behind the User Management page's vacation chip.
   *
   * The panel has always called `GET /admin/users/sellers`, but no such route
   * existed — the path matched `users/:id` with id "sellers" and failed UUID
   * validation, the frontend swallowed the error into an empty list, and the
   * vacation count read 0 regardless of the data. Mirrors `getAllBuyers`
   * (the buyers list had the identical dead-route defect, fixed earlier):
   * filters live in the query and `count` shares the `where`.
   */
  async getAllSellers(query: QuerySellersDto) {
    const { search, status, isVacation, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.SellerProfileWhereInput = {};

    if (search) {
      where.OR = [
        { companyName: { contains: search, mode: 'insensitive' } },
        { gstNumber: { contains: search, mode: 'insensitive' } },
        { panNumber: { contains: search, mode: 'insensitive' } },
        { user: { phone: { contains: search, mode: 'insensitive' } } },
        { user: { email: { contains: search, mode: 'insensitive' } } },
      ];
    }

    if (
      status &&
      ['UNVERIFIED', 'PENDING', 'VERIFIED', 'REJECTED'].includes(status.toUpperCase())
    ) {
      where.verificationStatus = status.toUpperCase() as VerificationStatus;
    }

    if (isVacation === 'true') where.isVacation = true;
    else if (isVacation === 'false') where.isVacation = false;

    const [data, total] = await Promise.all([
      this.prisma.sellerProfile.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          user: {
            select: { id: true, phone: true, email: true, status: true, createdAt: true },
          },
        },
      }),
      this.prisma.sellerProfile.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getPendingUsers() {
    return this.prisma.user.findMany({
      where: { status: UserStatus.PENDING },
      select: {
        id: true,
        phone: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        buyerProfile: true,
        sellerProfile: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async approveUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { sellerProfile: true },
    });

    if (!user) throw new NotFoundException('User not found');
    if (user.status === UserStatus.APPROVED) {
      throw new BadRequestException('User is already approved');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { status: UserStatus.APPROVED },
      select: {
        id: true, phone: true, email: true, role: true,
        status: true, createdAt: true, updatedAt: true,
        buyerProfile: true, sellerProfile: true,
      },
    });

    if (user.sellerProfile) {
      await this.prisma.sellerProfile.update({
        where: { userId },
        data: { verificationStatus: 'VERIFIED' },
      });
    }

    // Also approve buyer profile — set VERIFIED + default PREPAID tier so buyer can place orders
    const buyerProfile = await this.prisma.buyerProfile.findUnique({ where: { userId } });
    if (buyerProfile) {
      await this.prisma.buyerProfile.update({
        where: { userId },
        data: {
          verificationStatus: 'VERIFIED',
          creditTier: buyerProfile.creditTier ?? 'PREPAID', // preserve existing tier, or default to PREPAID
        },
      });
    }

    this.logger.log(`User ${userId} approved by admin`);
    await this.notificationsService.notifyUserVerified(userId, user.role);
    return updatedUser;
  }

  async rejectUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { sellerProfile: true },
    });

    if (!user) throw new NotFoundException('User not found');
    if (user.status === UserStatus.REJECTED) {
      throw new BadRequestException('User is already rejected');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { status: UserStatus.REJECTED },
      select: {
        id: true, phone: true, email: true, role: true,
        status: true, createdAt: true, updatedAt: true,
        buyerProfile: true, sellerProfile: true,
      },
    });

    if (user.sellerProfile) {
      await this.prisma.sellerProfile.update({
        where: { userId },
        data: { verificationStatus: 'REJECTED' },
      });
    }

    // Also reject buyer profile
    const buyerProfile = await this.prisma.buyerProfile.findUnique({ where: { userId } });
    if (buyerProfile) {
      await this.prisma.buyerProfile.update({
        where: { userId },
        data: { verificationStatus: 'REJECTED', creditTier: null },
      });
    }

    this.logger.log(`User ${userId} rejected by admin`);
    await this.notificationsService.notifyUserRejected(userId, user.role);
    return updatedUser;
  }

  async blockUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (user.status === UserStatus.BLOCKED) {
      throw new BadRequestException('User is already blocked');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { status: UserStatus.BLOCKED },
      select: {
        id: true, phone: true, email: true, role: true,
        status: true, createdAt: true, updatedAt: true,
        buyerProfile: true, sellerProfile: true,
      },
    });

    this.logger.log(`User ${userId} blocked by admin`);
    return updatedUser;
  }

  async unblockUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (user.status !== UserStatus.BLOCKED) {
      throw new BadRequestException('User is not blocked');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { status: UserStatus.APPROVED },
      select: {
        id: true, phone: true, email: true, role: true,
        status: true, createdAt: true, updatedAt: true,
        buyerProfile: true, sellerProfile: true,
      },
    });

    this.logger.log(`User ${userId} unblocked by admin`);
    return updatedUser;
  }

  // ════════════════════════════════════════════════════════
  // PRODUCT MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getAllProducts(query: AdminQueryProductsDto) {
    const { sellerId, categoryId, subCategoryId, search, isActive, approvalStatus, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.ProductWhereInput = { deletedAt: null };
    if (sellerId) where.sellerId = sellerId;
    if (categoryId) where.categoryId = categoryId;
    if (subCategoryId) where.subCategoryId = subCategoryId;
    if (isActive === 'true') where.isActive = true;
    if (isActive === 'false') where.isActive = false;
    if (approvalStatus && ['PENDING', 'APPROVED', 'REJECTED'].includes(approvalStatus.toUpperCase())) {
      where.approvalStatus = approvalStatus.toUpperCase() as ProductApprovalStatus;
    }

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { manufacturer: { contains: search, mode: 'insensitive' } },
        { chemicalComposition: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        select: {
          id: true,
          sku: true,
          name: true,
          chemicalComposition: true,
          manufacturer: true,
          mrp: true,
          gstPercent: true,
          minimumOrderQuantity: true,
          maximumOrderQuantity: true,
          isActive: true,
          approvalStatus: true,
          rejectionReason: true,
          createdAt: true,
          updatedAt: true,
          masterProduct: {
            select: {
              id: true,
              sku: true,
              _count: { select: { products: true } },
              // All live seller listings for this catalog product, so the admin
              // can see which sellers sell it (name/phone/price/stock/status)
              // without an extra request.
              products: {
                where: { deletedAt: null },
                select: {
                  id: true,
                  mrp: true,
                  isActive: true,
                  approvalStatus: true,
                  seller: {
                    select: {
                      id: true,
                      companyName: true,
                      city: true,
                      state: true,
                      user: { select: { phone: true } },
                    },
                  },
                  batches: { select: { stock: true } },
                },
              },
            },
          },
          seller: { select: { id: true, companyName: true, userId: true } },
          category: { select: { id: true, name: true } },
          subCategory: { select: { id: true, name: true } },
          batches: {
            select: { id: true, batchNumber: true, stock: true, expiryDate: true },
            orderBy: { expiryDate: 'asc' },
          },
          inventoryAlerts: {
            select: { id: true, alertType: true, message: true, createdAt: true },
            take: 5,
            orderBy: { createdAt: 'desc' },
          },
          _count: { select: { reviews: true, orderItems: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.product.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getProductById(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        seller: { select: { id: true, companyName: true, userId: true, city: true, state: true } },
        category: { select: { id: true, name: true } },
        subCategory: { select: { id: true, name: true } },
        batches: { orderBy: { expiryDate: 'asc' } },
        images: { select: { id: true, url: true } },
        inventoryAlerts: { orderBy: { createdAt: 'desc' }, take: 10 },
        _count: { select: { reviews: true, orderItems: true, cartItems: true } },
      },
    });

    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async updateProduct(id: string, payload: any) {
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundException('Product not found');

    const updateData: Prisma.ProductUpdateInput = {};
    if (payload.mrp !== undefined && payload.mrp !== "") updateData.mrp = Number(payload.mrp);
    if (payload.minimumOrderQuantity !== undefined && payload.minimumOrderQuantity !== "") updateData.minimumOrderQuantity = Number(payload.minimumOrderQuantity);
    if (payload.maximumOrderQuantity !== undefined && payload.maximumOrderQuantity !== "") updateData.maximumOrderQuantity = Number(payload.maximumOrderQuantity);
    if (payload.description !== undefined) updateData.description = payload.description;
    if (payload.gstPercent !== undefined && payload.gstPercent !== "") updateData.gstPercent = Number(payload.gstPercent);
    // categoryId is catalogue-owned (see the seller-side identity freeze in
    // ProductsService) — an admin can still re-categorise a listing away
    // from its MasterProduct here, with no check. Pre-existing, and admins
    // are trusted, but the right fix is to correct the category on the
    // MasterProduct itself, not on one seller's listing of it.
    if (payload.categoryId && payload.categoryId !== "") updateData.category = { connect: { id: payload.categoryId } };

    return this.prisma.product.update({
      where: { id },
      data: updateData,
    });
  }

  async disableProduct(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found');
    if (!product.isActive) throw new BadRequestException('Product is already disabled');

    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: { isActive: false },
      select: { id: true, name: true, isActive: true, updatedAt: true },
    });

    this.logger.log(`Product ${productId} disabled by admin`);
    return updated;
  }

  async enableProduct(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.isActive) throw new BadRequestException('Product is already active');

    // Same rule as approveProduct (see the comment there): an unlinked listing
    // cannot be made buyable by flipping isActive, so this route must not do it either.
    if (!product.masterProductId) {
      throw new BadRequestException(
        'This listing is not linked to a catalogue product, so enabling it would ' +
          'not make it visible to buyers. Add the product to the catalogue first, ' +
          'then ask the seller to list it against that entry.',
      );
    }

    if (!isApprovedForActivation(product.approvalStatus)) {
      throw new BadRequestException(
        'This listing has not been approved, so it cannot be enabled directly. ' +
          'Use the approve endpoint instead, which reviews and activates it together.',
      );
    }

    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: { isActive: true },
      select: { id: true, name: true, isActive: true, updatedAt: true },
    });

    this.logger.log(`Product ${productId} enabled by admin`);
    return updated;
  }

  async softDeleteProduct(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.deletedAt) throw new BadRequestException('Product is already deleted');

    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: { deletedAt: new Date(), isActive: false },
      select: { id: true, name: true, isActive: true, deletedAt: true },
    });

    this.logger.log(`Product ${productId} soft-deleted by admin`);
    return updated;
  }

  async approveProduct(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.approvalStatus === ProductApprovalStatus.APPROVED) {
      throw new BadRequestException('Product is already approved');
    }

    /**
     * Listings predating the catalogue rule have no master product, and the
     * storefront grid queries MasterProduct — so approving one sets isActive
     * without making it buyable, which is how the PENDING backlog grew. The
     * rows are left in place deliberately; this just stops one being promoted
     * into a visibility it cannot actually have. Rejection still works, so the
     * backlog stays cleanable.
     */
    if (!product.masterProductId) {
      throw new BadRequestException(
        'This listing is not linked to a catalogue product, so approving it would ' +
          'not make it visible to buyers. Add the product to the catalogue first, ' +
          'then ask the seller to list it against that entry.',
      );
    }

    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: {
        approvalStatus: ProductApprovalStatus.APPROVED,
        isActive: true,
        rejectionReason: null,
      },
      select: {
        id: true, name: true, isActive: true, approvalStatus: true, updatedAt: true,
        seller: { select: { id: true, companyName: true } },
      },
    });

    this.logger.log(`Product ${productId} approved by admin`);
    return updated;
  }

  async rejectProduct(productId: string, reason?: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.approvalStatus === ProductApprovalStatus.REJECTED) {
      throw new BadRequestException('Product is already rejected');
    }

    const updated = await this.prisma.product.update({
      where: { id: productId },
      data: {
        approvalStatus: ProductApprovalStatus.REJECTED,
        isActive: false,
        rejectionReason: reason || null,
      },
      select: {
        id: true, name: true, isActive: true, approvalStatus: true, rejectionReason: true, updatedAt: true,
        seller: { select: { id: true, companyName: true } },
      },
    });

    this.logger.log(`Product ${productId} rejected by admin${reason ? `: ${reason}` : ''}`);
    return updated;
  }

  // ════════════════════════════════════════════════════════
  // ORDER MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getAllOrders(query: AdminQueryOrdersDto) {
    const { status, sellerId, buyerId, dateFrom, dateTo, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.OrderWhereInput = {};
    if (status) where.orderStatus = status;
    if (buyerId) where.buyerId = buyerId;
    if (sellerId) where.items = { some: { sellerId } };

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) (where.createdAt as any).gte = new Date(dateFrom);
      if (dateTo) (where.createdAt as any).lte = new Date(dateTo);
    }

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        select: {
          id: true,
          totalAmount: true,
          orderStatus: true,
          paymentStatus: true,
          createdAt: true,
          updatedAt: true,
          buyer: {
            select: {
              id: true,
              phone: true,
              email: true,
              buyerProfile: { select: { legalName: true } },
            },
          },
          items: {
            select: {
              id: true,
              quantity: true,
              unitPrice: true,
              totalPrice: true,
              product: { select: { id: true, name: true } },
              seller: { select: { id: true, companyName: true } },
              settlement: { select: { id: true, payoutStatus: true } },
            },
          },
          address: true,
          payments: {
            select: { proofUrl: true },
            take: 1,
            orderBy: { createdAt: 'desc' },
          },
          _count: { select: { payments: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.order.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getOrderById(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        buyer: {
          select: {
            id: true,
            phone: true,
            email: true,
            buyerProfile: {
              select: {
                legalName: true,
                gstNumber: true,
                panNumber: true,
                drugLicenseNumber: true,
                drugLicenseNumber2: true,
                drugLicenseExpiry: true,
                drugLicenseExpiry2: true,
                address: true,
                city: true,
                state: true,
                pincode: true,
                drugLicenseUrl: true,
                drugLicenseUrl2: true,
                cancelCheck: true,
                document: true,
              }
            },


          },
        },
        items: {
          include: {
            product: { select: { id: true, name: true, manufacturer: true, mrp: true } },
            // Admins need to reach the seller behind each line item, so the
            // contact number and location come along with the name and id.
            seller: {
              select: {
                id: true,
                companyName: true,
                city: true,
                state: true,
                user: { select: { phone: true } },
              },
            },
          },
        },
        address: true,
        payments: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            amount: true,
            method: true,
            referenceNumber: true,
            proofUrl: true,
            verificationStatus: true,
            createdAt: true,
          },
        },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  async adminUpdateOrderStatus(orderId: string, dto: AdminUpdateOrderStatusDto) {
    const order = await this.prisma.order.findUnique({ 
      where: { id: orderId },
      include: { items: true }
    });
    if (!order) throw new NotFoundException('Order not found');

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { orderStatus: dto.status },
      include: {
        buyer: { select: { phone: true, buyerProfile: { select: { legalName: true } } } },
        items: {
          include: {
            // gstPercent: settlements pay the seller the tax they remit.
            product: { select: { name: true, gstPercent: true } },
            seller: { select: { companyName: true } },
          },
        },
      },
    });

    // Create settlements if status is DELIVERED and payment is successful
    if (updated.orderStatus === OrderStatus.DELIVERED && updated.paymentStatus === PaymentStatus.SUCCESS) {
      for (const item of updated.items) {
        const existing = await this.prisma.sellerSettlement.findUnique({
          where: { orderItemId: item.id },
        });
        if (!existing) {
          const { amount, commission } = calculateSettlement({
            totalPrice: item.totalPrice,
            gstPercent: (item as any).product?.gstPercent,
          });
          await this.prisma.sellerSettlement.create({
            data: {
              sellerId: item.sellerId,
              orderItemId: item.id,
              amount,
              commission,
              payoutStatus: 'PENDING',
            },
          });
        }
      }
    }

    this.logger.log(`Order ${orderId} status overridden to ${dto.status} by admin`);
    return updated;
  }

  // ════════════════════════════════════════════════════════
  // PAYMENT MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getAllPayments(query: AdminQueryPaymentsDto) {
    const { verificationStatus, orderId, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.PaymentWhereInput = {};
    if (verificationStatus) where.verificationStatus = verificationStatus;
    if (orderId) where.orderId = orderId;

    const [data, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        select: {
          id: true,
          orderId: true,
          amount: true,
          method: true,
          referenceNumber: true,
          proofUrl: true,
          verificationStatus: true,
          createdAt: true,
          updatedAt: true,
          order: {
            select: {
              id: true,
              totalAmount: true,
              orderStatus: true,
              buyer: { select: { id: true, phone: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.payment.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async adminConfirmPayment(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        order: {
          include: {
            items: {
                select: {
                  id: true,
                  sellerId: true,
                  totalPrice: true,
                  // Settlements pay the seller the GST they will remit,
                  // so the real slab must be loaded here.
                  product: { select: { gstPercent: true } },
                },
              },
          },
        },
      },
    });

    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.verificationStatus === PaymentVerificationStatus.CONFIRMED) {
      throw new BadRequestException('Payment is already confirmed');
    }
    if (payment.verificationStatus === PaymentVerificationStatus.REJECTED) {
      throw new BadRequestException('Cannot confirm a rejected payment');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const confirmed = await tx.payment.update({
        where: { id: paymentId },
        data: { verificationStatus: PaymentVerificationStatus.CONFIRMED },
      });

      // Recalculate order payment status
      const confirmedPayments = await tx.payment.findMany({
        where: {
          orderId: payment.orderId,
          verificationStatus: PaymentVerificationStatus.CONFIRMED,
        },
      });

      const totalPaid = confirmedPayments.reduce((sum, p) => sum + p.amount, 0);
      const newStatus =
        totalPaid >= payment.order.totalAmount
          ? PaymentStatus.SUCCESS
          : totalPaid > 0
            ? PaymentStatus.PARTIAL
            : PaymentStatus.PENDING;

      const isInitialStatus =
        payment.order.orderStatus === OrderStatus.PLACED ||
        payment.order.orderStatus === OrderStatus.ACCEPTED;

      await tx.order.update({
        where: { id: payment.orderId },
        data: {
          paymentStatus: newStatus,
          ...(newStatus === PaymentStatus.SUCCESS &&
            isInitialStatus && { orderStatus: OrderStatus.PAYMENT_RECEIVED }),
        },
      });

      // If fully paid AND delivered → create seller settlements
      if (
        newStatus === PaymentStatus.SUCCESS &&
        payment.order.orderStatus === OrderStatus.DELIVERED
      ) {
        for (const item of payment.order.items) {
          const existing = await tx.sellerSettlement.findUnique({
            where: { orderItemId: item.id },
          });
          if (!existing) {
            const { amount, commission } = calculateSettlement({
              totalPrice: item.totalPrice,
              gstPercent: (item as any).product?.gstPercent,
            });
            await tx.sellerSettlement.create({
              data: {
                sellerId: item.sellerId,
                orderItemId: item.id,
                amount,
                commission,
                payoutStatus: 'PENDING',
              },
            });
          }
        }
      }

      return { confirmed, totalPaid, newStatus };
    });

    this.logger.log(`Payment ${paymentId} confirmed by admin`);
    return {
      payment: result.confirmed,
      orderPaymentStatus: result.newStatus,
      totalPaid: result.totalPaid,
      totalAmount: payment.order.totalAmount,
    };
  }

  async adminRejectPayment(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.verificationStatus === PaymentVerificationStatus.REJECTED) {
      throw new BadRequestException('Payment is already rejected');
    }
    if (payment.verificationStatus === PaymentVerificationStatus.CONFIRMED) {
      throw new BadRequestException('Cannot reject a confirmed payment');
    }

    const rejected = await this.prisma.payment.update({
      where: { id: paymentId },
      data: { verificationStatus: PaymentVerificationStatus.REJECTED },
    });

    this.logger.log(`Payment ${paymentId} rejected by admin`);
    return rejected;
  }

  // ════════════════════════════════════════════════════════
  // MARKETING MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getMarketingProducts(slot?: any) {
    return this.prisma.marketingProduct.findMany({
      where: slot ? { slot } : {},
      include: {
        product: {
          include: {
            images: { take: 1 },
            seller: { select: { companyName: true } },
          },
        },
      },
      orderBy: { priority: 'desc' },
    });
  }

  async addMarketingProduct(dto: any) {
    const existing = await this.prisma.marketingProduct.findFirst({
      where: { productId: dto.productId, slot: dto.slot },
    });

    if (existing) {
      return this.prisma.marketingProduct.update({
        where: { id: existing.id },
        data: { priority: dto.priority ?? 0 },
      });
    }

    return this.prisma.marketingProduct.create({
      data: {
        productId: dto.productId,
        slot: dto.slot,
        priority: dto.priority ?? 0,
      },
    });
  }

  async removeMarketingProduct(id: string) {
    return this.prisma.marketingProduct.delete({
      where: { id },
    });
  }
  async getAllSettlements(query: AdminQuerySettlementsDto) {
    const { status, sellerId, orderItemId, dateFrom, dateTo, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.SellerSettlementWhereInput = {};
    if (status) where.payoutStatus = status;
    if (sellerId) where.sellerId = sellerId;
    if (orderItemId) where.orderItemId = orderItemId;

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) (where.createdAt as any).gte = new Date(dateFrom);
      if (dateTo) (where.createdAt as any).lte = new Date(dateTo);
    }

    const [data, total, pendingAgg, paidAgg] = await Promise.all([
      this.prisma.sellerSettlement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          seller: { select: { id: true, companyName: true, userId: true } },
          orderItem: {
            select: {
              id: true,
              orderId: true,
              totalPrice: true,
              product: { select: { id: true, name: true } },
            },
          },
        },
        skip,
        take: limit,
      }),
      this.prisma.sellerSettlement.count({ where }),
      /**
       * Totals over the WHOLE filtered set, not the page.
       *
       * The admin settlements screen was summing the twenty rows it happened
       * to be showing, so "Pending Payouts" reported a fraction of what
       * sellers were actually owed — and the figure changed as the admin
       * paged. Money owed cannot be a per-page number.
       */
      this.prisma.sellerSettlement.aggregate({
        where: { ...where, payoutStatus: { not: 'PAID' } },
        _sum: { amount: true },
      }),
      this.prisma.sellerSettlement.aggregate({
        where: { ...where, payoutStatus: 'PAID' },
        _sum: { amount: true },
      }),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      summary: {
        pendingAmount: pendingAgg._sum.amount ?? 0,
        paidAmount: paidAgg._sum.amount ?? 0,
      },
    };
  }

  async markSettlementPaid(settlementId: string, payoutReference: string, paymentProofUrl?: string) {
    const settlement = await this.prisma.sellerSettlement.findUnique({
      where: { id: settlementId },
    });

    if (!settlement) throw new NotFoundException('Settlement not found');
    if (settlement.payoutStatus === 'PAID') {
      throw new BadRequestException('Settlement is already paid');
    }

    const updated = await this.prisma.sellerSettlement.update({
      where: { id: settlementId },
      data: {
        payoutStatus: 'PAID',
        payoutReference,
        paymentProofUrl,
        payoutDate: new Date(),
      } as any,
      include: { seller: { select: { id: true, companyName: true } } },
    });

    this.logger.log(`Settlement ${settlementId} marked as paid by admin`);
    return updated;
  }

  async syncSettlements() {
    const orders = await this.prisma.order.findMany({
      where: {
        orderStatus: OrderStatus.DELIVERED,
        /**
         * The buyer must have PAID, not merely received the goods.
         *
         * This filter was missing, so the admin "Paid" button could settle a
         * seller for an order the buyer had not paid for - money out before
         * money in. Every other settlement path already required both
         * conditions; this one did not.
         */
        paymentStatus: PaymentStatus.SUCCESS,
      },
      // gstPercent is needed because the seller is paid the tax too.
      include: { items: { include: { product: { select: { gstPercent: true } } } } },
    });

    let createdCount = 0;
    for (const order of orders) {
      for (const item of order.items) {
        const existing = await this.prisma.sellerSettlement.findUnique({
          where: { orderItemId: item.id },
        });

        if (!existing) {
          /**
           * Was `commission = 0` and `amount = item.totalPrice`, which both
           * waived the platform's 5% and paid the seller a GST-exclusive
           * figure. Now identical to every other settlement path.
           */
          const { amount, commission } = calculateSettlement({
            totalPrice: item.totalPrice,
            gstPercent: (item as any).product?.gstPercent,
          });
          await this.prisma.sellerSettlement.create({
            data: {
              sellerId: item.sellerId,
              orderItemId: item.id,
              amount,
              commission,
              payoutStatus: 'PENDING',
            },
          });
          createdCount++;
        }
      }
    }

    const allItemIds = orders.flatMap(o => o.items.map(i => i.id));
    this.logger.log(`Sync settlements completed: ${createdCount} new records created.`);
    const syncedSettlements = await this.prisma.sellerSettlement.findMany({
      where: { orderItemId: { in: allItemIds } },
      include: {
        seller: { select: { id: true, companyName: true, userId: true } },
        orderItem: {
          select: {
            id: true,
            orderId: true,
            totalPrice: true,
            product: { select: { id: true, name: true } },
          },
        },
      },
    });

    return syncedSettlements;
  }

  // ════════════════════════════════════════════════════════
  // TICKET MANAGEMENT
  // ════════════════════════════════════════════════════════

  async getAllTickets(query: AdminQueryTicketsDto) {
    const { status, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.TicketWhereInput = {};
    if (status) where.status = status;

    const [data, total] = await Promise.all([
      this.prisma.ticket.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          subject: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          user: { select: { id: true, phone: true, role: true } },
          _count: { select: { messages: true } },
        },
        skip,
        take: limit,
      }),
      this.prisma.ticket.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getTicketById(ticketId: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        user: { select: { id: true, phone: true, email: true, role: true } },
        messages: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            senderId: true,
            message: true,
            createdAt: true,
            sender: { select: { id: true, phone: true, role: true } },
          },
        },
      },
    });

    if (!ticket) throw new NotFoundException('Ticket not found');
    return ticket;
  }

  async adminReplyTicket(adminUserId: string, ticketId: string, dto: AdminReplyTicketDto) {
    const ticket = await this.prisma.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException('Ticket not found');

    const [message] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          ticketId,
          senderId: adminUserId,
          message: dto.message,
        },
        select: { id: true, senderId: true, message: true, createdAt: true },
      }),
      this.prisma.ticket.update({
        where: { id: ticketId },
        data: { status: TicketStatus.IN_PROGRESS },
      }),
    ]);

    this.logger.log(`Admin replied to ticket ${ticketId}`);
    return message;
  }

  async adminUpdateTicketStatus(ticketId: string, dto: AdminUpdateTicketStatusDto) {
    const ticket = await this.prisma.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException('Ticket not found');

    const updated = await this.prisma.ticket.update({
      where: { id: ticketId },
      data: { status: dto.status },
      select: { id: true, subject: true, status: true, createdAt: true, updatedAt: true },
    });

    this.logger.log(`Ticket ${ticketId} status changed to ${dto.status} by admin`);
    return updated;
  }

  // ════════════════════════════════════════════════════════
  // NOTIFICATIONS
  // ════════════════════════════════════════════════════════

  /**
   * Send one notification to one user.
   *
   * The admin panel has called this on every approval since it was built —
   * "Account Verified! Your business profile has been verified." — but no such
   * route existed, so the request 404'd every time. The caller wraps it in a
   * try/catch, so nothing ever looked broken and no approved buyer or seller
   * has ever received it.
   *
   * Stores only `message`, exactly as the broadcast path does: the
   * notifications table has no title or type column.
   */
  async notifyUser(
    userId: string,
    dto: import('./dto/admin-notify-user.dto').AdminNotifyUserDto,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const notification = await this.prisma.notification.create({
      data: { userId: user.id, message: dto.message },
    });

    this.logger.log(`Notification sent to user ${userId}`);

    return { success: true, notificationId: notification.id };
  }

  async adminBroadcastNotification(adminUserId: string, dto: import('./dto/admin-broadcast-notification.dto').AdminBroadcastNotificationDto) {
    const { target, message } = dto;
    let whereClause: Prisma.UserWhereInput = { status: 'APPROVED' };

    if (target === 'BUYER') {
      whereClause.role = 'BUYER';
    } else if (target === 'SELLER') {
      whereClause.role = 'SELLER';
    }

    // Fetch matching users
    const users = await this.prisma.user.findMany({
      where: whereClause,
      select: { id: true, email: true, phone: true }
    });

    if (users.length === 0) {
      throw new BadRequestException('No active users found for the selected target audience.');
    }

    // Create notifications in bulk
    const notificationsData = users.map(user => ({
      userId: user.id,
      message,
    }));

    await this.prisma.notification.createMany({
      data: notificationsData,
    });

    // Save broadcast history
    await this.prisma.notificationBroadcast.create({
      data: {
        adminId: adminUserId,
        message,
        target,
        deliveredCount: users.length,
      },
    });

    // Simulate email/SMS triggers
    this.logger.log(`Broadcast Notification: Sent to ${users.length} users (Target: ${target}).`);
    users.forEach(u => {
      if (u.email) {
        // In a real app, this would push to an email queue (SQS, RabbitMQ, Bull)
        this.logger.debug(`[MOCK EMAIL] Sending notification to ${u.email}: ${message}`);
      }
    });

    return {
      success: true,
      deliveredCount: users.length,
      target
    };
  }

  /**
   * Get history of broadcasted notifications.
   */
  async getBroadcastHistory() {
    return this.prisma.notificationBroadcast.findMany({
      include: {
        admin: {
          select: {
            id: true,
            adminProfile: { select: { displayName: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Get history of broadcasted notifications sent by the current admin.
   */
  async getMyBroadcastHistory(adminId: string) {
    return this.prisma.notificationBroadcast.findMany({
      where: { adminId },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ════════════════════════════════════════════════════════
  // ADMIN MANAGEMENT (Role-Based Access)
  // ════════════════════════════════════════════════════════

  /**
   * Get all admins with their profiles and permissions
   */
  async getAdmins() {
    const admins = await this.prisma.user.findMany({
      where: { role: 'ADMIN' },
      select: {
        id: true,
        phone: true,
        email: true,
        status: true,
        createdAt: true,
        adminProfile: {
          select: {
            id: true,
            displayName: true,
            department: true,
            permissions: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return admins.map(admin => ({
      id: admin.id,
      phone: admin.phone,
      email: admin.email,
      status: admin.status,
      name: admin.adminProfile?.displayName || 'Unknown',
      department: admin.adminProfile?.department,
      permissions: admin.adminProfile?.permissions || '',
      createdAt: admin.createdAt,
    }));
  }

  /**
   * Get admin by ID with profile
   */
  async getAdminById(adminId: string) {
    const admin = await this.prisma.user.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        phone: true,
        email: true,
        status: true,
        createdAt: true,
        adminProfile: {
          select: {
            id: true,
            displayName: true,
            department: true,
            permissions: true,
          },
        },
      },
    });

    if (!admin || admin.id === null) {
      throw new NotFoundException('Admin not found');
    }

    return {
      id: admin.id,
      phone: admin.phone,
      email: admin.email,
      status: admin.status,
      name: admin.adminProfile?.displayName || 'Unknown',
      department: admin.adminProfile?.department,
      permissions: admin.adminProfile?.permissions || '',
      createdAt: admin.createdAt,
    };
  }

  /**
   * Create a new admin with role-based permissions
   */
  async createAdmin(createAdminDto: any) {
    const { phone, name, department, permissions } = createAdminDto;

    // Check if admin already exists
    const existingAdmin = await this.prisma.user.findFirst({
      where: { phone, role: 'ADMIN' },
    });

    if (existingAdmin) {
      throw new BadRequestException('Admin with this phone already exists');
    }

    // The phone column is unique across ALL roles. Without this check a number
    // already registered as a buyer/seller failed on the unique index and the
    // admin console only showed "Failed to create admin".
    const existingUser = await this.prisma.user.findUnique({
      where: { phone },
      select: { role: true },
    });
    if (existingUser) {
      throw new BadRequestException(
        `This phone number is already registered as a ${String(existingUser.role).toLowerCase()} account. ` +
          `Delete or change that account first, then create the admin.`,
      );
    }

    // Create admin user
    const adminUser = await this.prisma.user.create({
      data: {
        phone,
        email: `admin+${phone}@pharmabag.in`,
        password: '', // Will be set on first login via OTP
        role: 'ADMIN',
        status: 'PENDING',
        adminProfile: {
          create: {
            displayName: name,
            department: department || '',
            permissions: permissions || '',
          },
        },
      },
      include: { adminProfile: true },
    });

    return {
      id: adminUser.id,
      phone: adminUser.phone,
      email: adminUser.email,
      name: adminUser.adminProfile?.displayName,
      department: adminUser.adminProfile?.department,
      permissions: adminUser.adminProfile?.permissions || '',
      createdAt: adminUser.createdAt,
    };
  }

  /**
   * Update admin profile and permissions
   */
  async updateAdmin(adminId: string, updateAdminDto: any) {
    const { name, department, permissions } = updateAdminDto;

    const admin = await this.prisma.user.findUnique({
      where: { id: adminId },
      include: { adminProfile: true },
    });

    if (!admin || admin.role !== 'ADMIN') {
      throw new NotFoundException('Admin not found');
    }

    // Update or create admin profile (using upsert to avoid 500 if profile is missing)
    const updatedAdmin = await this.prisma.adminProfile.upsert({
      where: { userId: adminId },
      create: {
        userId: adminId,
        displayName: name || admin.phone,
        department: department || '',
        permissions: permissions || '',
      },
      update: {
        ...(name && { displayName: name }),
        ...(department !== undefined && { department }),
        ...(permissions !== undefined && { permissions }),
      },
      include: {
        user: {
          select: {
            id: true,
            phone: true,
            email: true,
            createdAt: true,
          },
        },
      },
    });

    return {
      id: updatedAdmin.userId,
      phone: updatedAdmin.user.phone,
      email: updatedAdmin.user.email,
      name: updatedAdmin.displayName,
      department: updatedAdmin.department,
      permissions: updatedAdmin.permissions || '',
      createdAt: updatedAdmin.user.createdAt,
    };
  }

  /**
   * Delete admin (soft delete by status + remove from admin role)
   */
  async deleteAdmin(adminId: string) {
    const admin = await this.prisma.user.findUnique({
      where: { id: adminId },
    });

    if (!admin || admin.role !== 'ADMIN') {
      throw new NotFoundException('Admin not found');
    }

    // Delete admin profile
    await this.prisma.adminProfile.delete({
      where: { userId: adminId },
    });

    // Remove admin user or just mark as blocked
    await this.prisma.user.update({
      where: { id: adminId },
      data: { status: 'BLOCKED' },
    });

    return { success: true, message: 'Admin deleted successfully' };
  }

  // ════════════════════════════════════════════════════════
  // ANALYTICS
  // ════════════════════════════════════════════════════════

  async getRevenueChart(period: string = '30d') {
    return [
      { name: 'W1', revenue: 0 },
      { name: 'W2', revenue: 0 },
      { name: 'W3', revenue: 0 },
      { name: 'W4', revenue: 0 },
    ];
  }

  async getOrdersChart(period: string = '30d') {
    return [
      { name: 'W1', orders: 0 },
      { name: 'W2', orders: 0 },
      { name: 'W3', orders: 0 },
      { name: 'W4', orders: 0 },
    ];
  }

  async getTopProducts(limit: number = 10) {
    return this.prisma.product.findMany({
      take: Number(limit) || 10,
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, mrp: true }
    });
  }

  async getTopSellers(limit: number = 10) {
    return this.prisma.sellerProfile.findMany({
      take: Number(limit) || 10,
      orderBy: { createdAt: 'desc' },
      select: { id: true, companyName: true, rating: true, user: { select: { phone: true } } }
    });
  }

  // ═══════════════════════════════════════════════════
  // GST/PAN VERIFICATION STATUS (Admin Override)
  // ═══════════════════════════════════════════════════

  async updateBuyerGstPanStatus(
    buyerId: string,
    dto: { verified: boolean; creditTier?: import('@prisma/client').CreditTier },
  ) {
    const buyer = await this.prisma.buyerProfile.findUnique({
      where: { id: buyerId },
    });

    if (!buyer) {
      throw new NotFoundException('Buyer profile not found');
    }

    const profile = await this.prisma.buyerProfile.update({
      where: { id: buyerId },
      data: {
        verificationStatus: dto.verified ? 'VERIFIED' : 'REJECTED',
        creditTier: dto.verified ? (dto.creditTier ?? null) : null,
      },
    });

    // Also update user status based on verification decision
    await this.prisma.user.update({
      where: { id: buyer.userId },
      data: {
        status: dto.verified ? UserStatus.APPROVED : UserStatus.REJECTED,
      },
    });

    this.logger.log(
      `Buyer ${buyerId} ${dto.verified ? 'approved' : 'rejected'} — creditTier: ${dto.creditTier ?? 'none'}`,
    );

    if (dto.verified) {
      await this.notificationsService.notifyUserVerified(buyer.userId, 'BUYER');
    } else {
      await this.notificationsService.notifyUserRejected(buyer.userId, 'BUYER');
    }

    return profile;
  }

  async updateSellerGstPanStatus(
    sellerId: string,
    dto: { verified: boolean; creditTier?: import('@prisma/client').CreditTier },
  ) {
    const seller = await this.prisma.sellerProfile.findUnique({
      where: { id: sellerId },
    });

    if (!seller) {
      throw new NotFoundException('Seller profile not found');
    }

    const updated = await this.prisma.sellerProfile.update({
      where: { id: sellerId },
      data: {
        verificationStatus: dto.verified ? 'VERIFIED' : 'REJECTED',
        creditTier: dto.verified ? (dto.creditTier ?? null) : null,
      },
    });

    if (dto.verified) {
      await this.notificationsService.notifyUserVerified(seller.userId, 'SELLER');
    } else {
      await this.notificationsService.notifyUserRejected(seller.userId, 'SELLER');
    }

    return updated;

  }

  // ═══════════════════════════════════════════════════
  // SUGGESTIONS (MASTER PRODUCTS)
  // ═══════════════════════════════════════════════════

  async getSuggestions(query: AdminQuerySuggestionsDto) {
    const { search, categoryId, subCategoryId, page = 1, limit = 20, isActive } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.MasterProductWhereInput = { deletedAt: null };
    if (categoryId) where.categoryId = categoryId;
    if (subCategoryId) where.subCategoryId = subCategoryId;
    if (isActive === 'true') where.isActive = true;
    if (isActive === 'false') where.isActive = false;

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { manufacturer: { contains: search, mode: 'insensitive' } },
        { chemicalComposition: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.masterProduct.findMany({
        where,
        include: { category: { select: { id: true, name: true } }, subCategory: { select: { id: true, name: true } }, images: { select: { id: true, url: true, altText: true }, take: 1 }, company: { select: { id: true, name: true } }, chemicalCompositionRef: { select: { id: true, name: true } } },
        orderBy: { name: 'asc' },
        skip,
        take: limit,
      }),
      this.prisma.masterProduct.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async getSuggestionById(id: string) {
    const suggestion = await this.prisma.masterProduct.findUnique({
      where: { id },
      include: { category: { select: { id: true, name: true } }, subCategory: { select: { id: true, name: true } }, images: { select: { id: true, url: true, altText: true } }, company: { select: { id: true, name: true } }, chemicalCompositionRef: { select: { id: true, name: true } }, products: {
          select: { id: true, seller: { select: { companyName: true } }, mrp: true },
          take: 10,
        },
      },
    });

    if (!suggestion) throw new NotFoundException('Suggestion not found');
    return suggestion;
  }

  async createSuggestion(dto: import('./dto/update-suggestion.dto').UpdateSuggestionDto) {
    const slug = slugify(`${dto.name}-${dto.manufacturer}`, { lower: true, strict: true });
    
    /**
     * Blank optional text is stored as NULL, not ''.
     *
     * The storefront tests these fields with `?.trim()` to decide whether to
     * render a section, so an empty string would be indistinguishable from a
     * value here — but it also makes "never filled in" and "deliberately
     * cleared" look different in the database for no reason.
     */
    const orNull = (v?: string) => (v?.trim() ? v.trim() : null);

    return this.prisma.masterProduct.create({
      data: {
        name: dto.name || '',
        manufacturer: dto.manufacturer || '',
        chemicalComposition: dto.chemicalComposition || '',
        description: dto.description || '',
        mrp: dto.mrp,
        gstPercent: dto.gstPercent,
        categoryId: dto.categoryId || '',
        subCategoryId: dto.subCategoryId || '',
        slug,
        isActive: dto.isActive ?? true,
        /*
          Content and SEO on CREATE. These were previously dropped: create
          shares UpdateSuggestionDto, so validation accepted them and then the
          write ignored them — anything typed while adding a product vanished
          without an error. That is why the SEO panel was edit-only.
        */
        directionsForUse: orNull(dto.directionsForUse),
        safetyAdvice: orNull(dto.safetyAdvice),
        therapeuticClass: orNull(dto.therapeuticClass),
        sideEffects: orNull(dto.sideEffects),
        packSize: orNull(dto.packSize),
        storageAndHandling: orNull(dto.storageAndHandling),
        metaTitle: orNull(dto.metaTitle),
        metaDescription: orNull(dto.metaDescription),
        ogImage: orNull(dto.ogImage),
        pageIntro: orNull(dto.pageIntro),
        faq: dto.faq?.length ? (dto.faq as Prisma.InputJsonValue) : Prisma.DbNull,
      },
      include: {
        category: { select: { id: true, name: true } },
        subCategory: { select: { id: true, name: true } },
      },
    });
  }

  async updateSuggestion(id: string, dto: import('./dto/update-suggestion.dto').UpdateSuggestionDto) {
    const suggestion = await this.prisma.masterProduct.findUnique({ where: { id } });
    if (!suggestion) throw new NotFoundException('Suggestion not found');

    const updated = await this.prisma.masterProduct.update({
      where: { id },
      data: {
        ...(dto.name && { name: dto.name }),
        ...(dto.manufacturer && { manufacturer: dto.manufacturer }),
        ...(dto.chemicalComposition && { chemicalComposition: dto.chemicalComposition }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.mrp !== undefined && { mrp: dto.mrp }),
        ...(dto.gstPercent !== undefined && { gstPercent: dto.gstPercent }),
        ...(dto.categoryId && { categoryId: dto.categoryId }),
        ...(dto.subCategoryId && { subCategoryId: dto.subCategoryId }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        // Product page content. Same undefined-check reasoning as the SEO
        // fields below: these are rendered on the live product page, and an
        // empty string means "remove this section", not "leave it alone".
        ...(dto.directionsForUse !== undefined && { directionsForUse: dto.directionsForUse.trim() || null }),
        ...(dto.safetyAdvice !== undefined && { safetyAdvice: dto.safetyAdvice.trim() || null }),
        ...(dto.therapeuticClass !== undefined && { therapeuticClass: dto.therapeuticClass.trim() || null }),
        ...(dto.sideEffects !== undefined && { sideEffects: dto.sideEffects.trim() || null }),
        ...(dto.packSize !== undefined && { packSize: dto.packSize.trim() || null }),
        ...(dto.storageAndHandling !== undefined && { storageAndHandling: dto.storageAndHandling.trim() || null }),
        ...(dto.pageIntro !== undefined && { pageIntro: dto.pageIntro.trim() || null }),
        // An empty ARRAY clears the FAQ override so the generated list returns.
        // Prisma.DbNull, not null: a nullable Json column needs the sentinel.
        ...(dto.faq !== undefined && {
          faq: dto.faq.length ? (dto.faq as Prisma.InputJsonValue) : Prisma.DbNull,
        }),
        // SEO overrides: explicit undefined-checks because empty string is a
        // real instruction — "clear this override" — stored as null so the
        // storefront falls back to its generated head.
        ...(dto.metaTitle !== undefined && { metaTitle: dto.metaTitle.trim() || null }),
        ...(dto.metaDescription !== undefined && { metaDescription: dto.metaDescription.trim() || null }),
        ...(dto.ogImage !== undefined && { ogImage: dto.ogImage.trim() || null }),
      },
      include: {
        category: { select: { id: true, name: true } },
        subCategory: { select: { id: true, name: true } },
      },
    });

    // Image SEO fields apply to the product's first image (products carry at
    // most one today). Silently skipped when there is no image yet - the
    // upload endpoint is the way to create one.
    if (dto.imageAltText !== undefined || dto.imageFileName !== undefined) {
      const image = await this.prisma.masterProductImage.findFirst({
        where: { masterProductId: id },
        orderBy: { createdAt: 'asc' },
      });
      if (image) {
        const data: { altText?: string | null; url?: string } = {};
        if (dto.imageAltText !== undefined) {
          // Empty string = clear override; storefront falls back to
          // "<name> - PharmaBag".
          data.altText = dto.imageAltText.trim() || null;
        }
        if (dto.imageFileName !== undefined && dto.imageFileName.trim()) {
          data.url = await this.storage.renameCatalogueImage(
            image.url,
            dto.imageFileName,
          );
        }
        if (Object.keys(data).length > 0) {
          await this.prisma.masterProductImage.update({
            where: { id: image.id },
            data,
          });
          await this.prisma.masterProduct.update({
            where: { id },
            data: { updatedAt: new Date() },
          });
        }
      }
    }

    return updated;
  }

  /**
   * Upload (or replace) a master product's catalogue image.
   *
   * File name defaults to the storefront convention
   * `<product-name>-pharmabag` unless the caller supplies one; alt text
   * stays NULL unless supplied, which renders as "<name> - PharmaBag".
   */
  async setSuggestionImage(
    id: string,
    file: Express.Multer.File,
    opts: { fileName?: string; altText?: string },
  ) {
    const product = await this.prisma.masterProduct.findUnique({
      where: { id },
      select: { id: true, name: true },
    });
    if (!product) throw new NotFoundException('Suggestion not found');

    const base =
      opts.fileName?.trim() || sanitizeImageBaseName(`${product.name}-pharmabag`);
    const url = await this.storage.uploadCatalogueImage(file, base);
    const altText = opts.altText?.trim() || null;

    const existing = await this.prisma.masterProductImage.findFirst({
      where: { masterProductId: id },
      orderBy: { createdAt: 'asc' },
    });
    const image = existing
      ? await this.prisma.masterProductImage.update({
          where: { id: existing.id },
          data: { url, altText },
        })
      : await this.prisma.masterProductImage.create({
          data: { masterProductId: id, url, altText },
        });
    await this.prisma.masterProduct.update({
      where: { id },
      data: { updatedAt: new Date() },
    });
    return image;
  }


  async deleteSuggestion(id: string) {
    const suggestion = await this.prisma.masterProduct.findUnique({ where: { id } });
    if (!suggestion) throw new NotFoundException('Suggestion not found');

    return this.prisma.masterProduct.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
  }

  async importSuggestions(buffer: Buffer): Promise<{ success: boolean; recordsProcessed: number; errors: string[] }> {
    const rawRecords: any[] = [];
    const errors: string[] = [];
    let count = 0;

    return new Promise((resolve) => {
      const stream = Readable.from(buffer);

      stream
        .pipe(csv())
        .on('data', (data) => rawRecords.push(data))
        .on('error', (err) => {
          this.logger.error(`CSV Parsing Error: ${err.message}`);
          resolve({ success: false, recordsProcessed: 0, errors: [`Parsing error: ${err.message}`] });
        })
        .on('end', async () => {
          try {
            this.logger.log(`Starting CSV import: ${rawRecords.length} records found`);

            // 1. Filter out empty/invalid rows early
            const records = rawRecords.filter(r => (r['name'] || r['PRODUCT NAME'])?.trim());
            if (records.length === 0) {
              return resolve({ success: true, recordsProcessed: 0, errors: ['No valid products found in CSV'] });
            }

            // 2. Pre-resolve all Categories
            const uniqueCategoryNames = [...new Set(records.map(r => (r['category'] || r['Category'])?.trim()).filter(Boolean))] as string[];
            const catCache = new Map<string, string>();
            
            // Load existing
            const existingCats = await this.prisma.category.findMany({
              where: { name: { in: uniqueCategoryNames } }
            });
            existingCats.forEach(c => catCache.set(c.name, c.id));

            // Missing categories are NOT created. They are made deliberately
            // in Admin → Categories; an import that names one which does not
            // exist skips those rows and reports them, rather than minting a
            // category that immediately gets its own landing page and sitemap
            // entry. Same reason the "Uncategorized"/"General" fallbacks are
            // gone: a row with no category is a row to fix, not to file away.

            // 3. Pre-resolve all Subcategories
            const subCatPairs = new Set<string>(); // "catName|subName"
            records.forEach(r => {
              const c = (r['category'] || r['Category'])?.trim() || 'Uncategorized';
              const s = (r['subCategory'] || r['Sub category'])?.trim();
              if (s) subCatPairs.add(`${c}|${s}`);
            });

            const subCatCache = new Map<string, string>(); // "catName|subName" -> id
            
            for (const pair of subCatPairs) {
              const [catName, subName] = pair.split('|');
              const categoryId = catCache.get(catName);
              if (!categoryId) continue; // unknown category — the row is reported below

              const subCat = await this.prisma.subCategory.findFirst({
                where: { name: subName, categoryId }
              });
              if (subCat) subCatCache.set(pair, subCat.id);
            }

            // 4. Process Products in Chunks
            const CHUNK_SIZE = 50;
            for (let i = 0; i < records.length; i += CHUNK_SIZE) {
              const chunk = records.slice(i, i + CHUNK_SIZE);
              
              await Promise.all(chunk.map(async (row) => {
                try {
                  const productName = (row['name'] || row['PRODUCT NAME'])?.trim();
                  const manufacturer = (row['manufacturer'] || row['COMPANY NAME'])?.trim() || 'UNKNOWN';
                  const chemicalComposition = (row['chemicalComposition'] || row['CHEMICAL COMBINATION'])?.trim() || 'N/A';
                  const categoryName = (row['category'] || row['Category'])?.trim();
                  const subCategoryName = (row['subCategory'] || row['Sub category'])?.trim();
                  const gstStr = String(row['gstPercent'] || row['GST'] || '0').trim();
                  const mrpStr = String(row['mrp'] || '0').trim();
                  const description = row['description']?.trim() || '';
                  const imageUrl = (row['imageUrl'] || row['IMAGE URL'])?.trim();

                  const gstPercent = parseFloat(gstStr.replace('%', '')) || 0;
                  const mrp = parseFloat(mrpStr) || 0;
                  if (!categoryName || !subCategoryName) {
                    errors.push(`Row (${productName}): missing category or sub-category`);
                    return;
                  }

                  const categoryId = catCache.get(categoryName);
                  if (!categoryId) {
                    errors.push(
                      `Row (${productName}): Category '${categoryName}' does not exist — create it in Admin → Categories, then re-upload this row`,
                    );
                    return;
                  }

                  const subCategoryId = subCatCache.get(`${categoryName}|${subCategoryName}`);
                  if (!subCategoryId) {
                    errors.push(
                      `Row (${productName}): Sub-category '${subCategoryName}' does not exist under '${categoryName}' — create it in Admin → Categories, then re-upload this row`,
                    );
                    return;
                  }

                  const slug = slugify(`${productName}-${manufacturer}`, { lower: true, strict: true }) || `p-${Date.now()}-${Math.random()}`;

                  const masterProduct = await this.prisma.masterProduct.upsert({
                    where: { externalId: (row.id as string) || slug },
                    update: {
                      name: productName,
                      manufacturer,
                      chemicalComposition,
                      mrp,
                      description,
                      gstPercent,
                      categoryId,
                      subCategoryId,
                      updatedAt: new Date(),
                    },
                    create: {
                      name: productName,
                      slug,
                      externalId: row.id || slug,
                      manufacturer,
                      chemicalComposition,
                      mrp,
                      description,
                      gstPercent,
                      categoryId,
                      subCategoryId,
                      isActive: true,
                    },
                  });

                  if (imageUrl) {
                    await this.prisma.masterProductImage.upsert({
                      where: { id: `img-${masterProduct.id}` },
                      update: { url: imageUrl },
                      create: {
                        id: `img-${masterProduct.id}`,
                        masterProductId: masterProduct.id,
                        url: imageUrl,
                      },
                    });
                  }

                  count++;
                } catch (err) {
                  errors.push(`Row error (${row['PRODUCT NAME']}): ${err.message}`);
                }
              }));
              
              if (i % 500 === 0) {
                this.logger.log(`Import progress: ${i}/${records.length} processed`);
              }
            }

            this.logger.log(`Import finished: ${count} records processed, ${errors.length} errors`);
            resolve({ success: true, recordsProcessed: count, errors: errors.slice(0, 100) }); // Cap error log
          } catch (err) {
            this.logger.error(`Critical CSV Import Error: ${err.message}`);
            resolve({ success: false, recordsProcessed: count, errors: [`Global error: ${err.message}`] });
          }
        });
    });
  }

  // `resolveDefaultCategory` ("Uncategorized") and `resolveDefaultSubCategory`
  // ("General") were removed: they created categories as a side-effect of an
  // import, which is exactly what this change stops. A row that names no
  // category is now reported and skipped.

  async deleteUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        sellerProfile: true,
        buyerProfile: true,
      },
    });

    if (!user) throw new NotFoundException('User not found');

    /**
     * Refuse to hard-delete anyone who has traded.
     *
     * Deleting a user used to destroy the COUNTERPARTY'S records, in both
     * directions, and the old code said so in a comment ("might leave orders
     * empty or with incorrect totals"):
     *
     *  - Deleting a SELLER ran `orderItem.deleteMany({ sellerId })`, which
     *    pulled that seller's lines out of OTHER BUYERS' completed orders —
     *    those orders keep their total but lose the items that justify it — and
     *    `sellerSettlement.deleteMany`, erasing the record of money paid or
     *    owed.
     *  - Deleting a BUYER cascades `User → Order → OrderItem`, so every
     *    seller's record of those sales disappears; the old code additionally
     *    pre-deleted the attached settlements purely to unblock that cascade,
     *    erasing what sellers were owed.
     *
     * Financial history is not the deleted user's alone to remove, so a user
     * who has traded can no longer be hard-deleted at all. Blocking them is the
     * right tool and already exists (`PATCH /admin/users/:id/block`).
     *
     * Users with no trading history — abandoned signups, test accounts,
     * duplicates, which is what this button is actually used for — delete
     * exactly as they did before.
     */
    const [orderCount, orderItemCount, settlementCount] = await Promise.all([
      this.prisma.order.count({ where: { buyerId: userId } }),
      user.sellerProfile
        ? this.prisma.orderItem.count({
            // Also lines for this seller's PRODUCTS booked under another
            // seller: order_items.productId is ON DELETE RESTRICT, so those
            // block the products' cascade and surfaced as a bare 500.
            where: {
              OR: [
                { sellerId: user.sellerProfile.id },
                { product: { sellerId: user.sellerProfile.id } },
              ],
            },
          })
        : Promise.resolve(0),
      user.sellerProfile
        ? this.prisma.sellerSettlement.count({ where: { sellerId: user.sellerProfile.id } })
        : Promise.resolve(0),
    ]);

    const blockers: string[] = [];
    if (orderCount > 0) {
      blockers.push(`${orderCount} order${orderCount === 1 ? '' : 's'} placed`);
    }
    if (orderItemCount > 0) {
      blockers.push(
        `${orderItemCount} order line${orderItemCount === 1 ? '' : 's'} sold to other buyers`,
      );
    }
    if (settlementCount > 0) {
      blockers.push(
        `${settlementCount} settlement record${settlementCount === 1 ? '' : 's'}`,
      );
    }

    if (blockers.length > 0) {
      this.logger.warn(
        `Refused hard delete of user ${userId}: ${blockers.join(', ')}`,
      );
      throw new BadRequestException(
        `This account cannot be deleted because it has ${blockers.join(', ')}. ` +
          `Deleting it would remove those records from the other party's order and payment history. ` +
          `Block the account instead if you need to stop it being used.`,
      );
    }

    this.logger.log(`Starting hard delete for user ${userId} (Role: ${user.role})`);

    try {
      return await this.prisma.$transaction(async (tx) => {
        /*
          No seller branch any more. The two statements that lived here only
          existed to clear other people's order lines and settlements out of
          the way, and the guard above proves there are none. If that guard
          ever develops a hole, the foreign keys now refuse the delete — a
          failed request is a far better outcome than silent corruption.
        */

        // Buyer-owned records that are genuinely this user's to remove.
        if (user.buyerProfile) {
          // Delete custom orders
          await tx.customOrder.deleteMany({
            where: { buyerId: user.buyerProfile.id },
          });

          // Disconnect referral codes (set buyerId to null)
          await tx.referralCode.updateMany({
            where: { buyerId: user.buyerProfile.id },
            data: { buyerId: null },
          });
        }

        // 3. Broadcasts this user sent as an admin. Not gated on the CURRENT
        // role: an admin whose role was later changed (e.g. to SELLER by
        // logging in to the seller app) still owns these rows, and
        // notification_broadcasts_adminId_fkey refuses the delete otherwise.
        await tx.notificationBroadcast.deleteMany({
          where: { adminId: userId },
        });

        // 4. Finally, delete the user (this will cascade to profiles, orders, etc.)
        const deleted = await tx.user.delete({
          where: { id: userId },
        });

        this.logger.log(`User ${userId} and all related data hard-deleted successfully`);
        return deleted;
      }, {
        timeout: 15000 // Increase timeout for large deletions
      });
    } catch (error) {
      this.logger.error(`Failed to delete user ${userId}: ${error.message}`, error.stack);
      // A foreign-key refusal (P2003) or a required-relation violation (P2014)
      // means some other record still points at this user. Left alone it
      // reaches the admin as an opaque "Internal server error"; say which link
      // blocked it so it can be cleaned up or the account blocked instead.
      if (error?.code === 'P2003' || error?.code === 'P2014') {
        const link =
          error?.meta?.field_name ?? error?.meta?.constraint ?? error?.meta?.relation_name;
        throw new BadRequestException(
          `This account cannot be deleted because other records still reference it` +
            `${link ? ` (${link})` : ''}. Block the account instead, or remove those records first.`,
        );
      }
      throw error;
    }
  }
}
