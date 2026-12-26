import { IsIn, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class SendOtpDto {
  @ApiProperty({ example: '9831864222', description: '10-digit Indian mobile number' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[6-9]\d{9}$/, {
    message: 'Phone must be a valid 10-digit Indian mobile number',
  })
  phone: string;

  @ApiProperty({
    example: 'SELLER',
    enum: ['BUYER', 'SELLER', 'ADMIN'],
    required: false,
    description: 'The app the login is from. Lets the server refuse an admin number in the buyer/seller apps.',
  })
  @IsOptional()
  @IsIn(['BUYER', 'SELLER', 'ADMIN'])
  role?: 'BUYER' | 'SELLER' | 'ADMIN';
}
